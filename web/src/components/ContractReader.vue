<script lang="ts">
import type { MaterialInfo } from '../drafts';
export interface ContractFill {
  supplier: { id: number; name: string; status: string } | null;
  items: Array<{ material: MaterialInfo; unitPrice: string; quantity: string }>;
  freight: string;
  discount: string;
  expectedOn: string | null;
}
</script>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { showConfirmDialog, showToast } from 'vant';
import MaterialPicker from './MaterialPicker.vue';
import SupplierPicker from './SupplierPicker.vue';
import { api, ApiError, errorMessage } from '../api';
import { comma, fenText, fromScaled, lineFen, toScaled } from '../money';
import type { ContractItem, ContractResult, MaterialDetail, OrderForm } from '../types';

/** 上传合同自动填单：选文件 → 服务器读内容 → 人核对 → 填进采购单。合同不保存。 */
const props = defineProps<{ form: OrderForm | null; filled: boolean }>();
const emit = defineEmits<{ fill: [r: ContractFill] }>();

const input = ref<HTMLInputElement>();
const show = ref(false);
const reading = ref(false);
const failed = ref('');
const r = ref<ContractResult | null>(null);
const supplier = ref<ContractFill['supplier']>(null);
interface Row extends ContractItem {
  material: MaterialInfo | null;
  off: boolean;
}
const rows = ref<Row[]>([]);

const blocked = computed(() => !!supplier.value && ['paused', 'blacklisted'].includes(supplier.value.status));

async function read() {
  const f = input.value?.files?.[0];
  if (!f) return;
  input.value!.value = '';
  failed.value = '';
  r.value = null;
  show.value = true;
  if (f.size > 20 * 1024 * 1024) {
    failed.value = '文件太大，最多 20MB';
    return;
  }
  reading.value = true;
  try {
    const got = await api.upload<ContractResult>('/contracts/read', f);
    r.value = got;
    supplier.value = got.supplier.match;
    rows.value = got.items.map((i) => ({ ...i, material: i.match, off: false }));
  } catch (err) {
    failed.value = errorMessage(err);
  } finally {
    reading.value = false;
  }
}

// ---------- 供应商 ----------
const supplierOpen = ref(false);
const supplierPreset = ref({ create: false, name: '', contact: '', phone: '' });
function chooseSupplier(create: boolean) {
  const s = r.value!.supplier;
  // 选已有的：全名多半搜不到，留空让人自己搜
  supplierPreset.value = create ? { create, name: s.name, contact: s.contact, phone: s.phone } : { create, name: '', contact: '', phone: '' };
  supplierOpen.value = true;
}

// ---------- 物资 ----------
const materialOpen = ref(false);
const materialPreset = ref<{ create: boolean; name: string; spec: string; unit: string; stock: { unit: string; per: string } | null }>({ create: false, name: '', spec: '', unit: '', stock: null });
let current = 0;
function chooseMaterial(n: number, create: boolean) {
  const i = rows.value[n]!;
  current = n;
  materialPreset.value = { create, name: i.name, spec: i.spec, unit: i.unit, stock: stockOf(i) };
  materialOpen.value = true;
}
/** 合同按总瓦数计价、另写了块数的：1 块 = 总瓦数 ÷ 块数。除不尽的由人填 */
function stockOf(i: Row): { unit: string; per: string } | null {
  if (!i.pieces?.unit || i.pieces.unit === i.unit) return null;
  const all = toScaled(i.quantity, 6);
  const n = toScaled(i.pieces.quantity, 6);
  if (!all || !n) return null;
  const per = (all * 1000n) / n;
  return { unit: i.pieces.unit, per: per * n === all * 1000n ? fromScaled(per, 3) : '' };
}

/** 一键新增：有名称和单位的才行。组件要填"1 块等于多少 W"，单独新增 */
const easy = (i: Row) => !i.off && !i.material && i.name !== '' && i.unit !== '' && !i.pieces && !/组件/.test(i.name);
const newOnes = computed(() => rows.value.filter(easy));
/** 同一种物资在合同里出现几次的，只算一种 */
const kinds = computed(() => [...new Map(newOnes.value.map((i) => [`${i.name}|${i.spec}`.toLowerCase().replace(/\s/g, ''), i])).values()]);
const freightClash = computed(() => !!Number(r.value?.freight) && /(卖|乙|供)方[^甲买需]{0,6}(承担|负担|支付)/.test(r.value?.freightNote ?? ''));
const adding = ref(false);
async function addAll() {
  const list = newOnes.value;
  try {
    await showConfirmDialog({
      title: `新增 ${kinds.value.length} 种物资？`,
      message: `${kinds.value.map((i) => `${i.name} ${i.spec}（${i.unit}）`).join('\n')}\n\n名称和规格请先和合同核对好。`,
      messageAlign: 'left',
      confirmButtonText: '新增',
    });
  } catch {
    return;
  }
  adding.value = true;
  try {
    for (const i of list) {
      let id: number;
      try {
        id = (await api.post<{ id: number }>('/materials', { name: i.name, spec: i.spec, priceUnit: i.unit })).id;
      } catch (err) {
        // 别人刚好也建了一样的，就用那一条
        const existing = err instanceof ApiError ? Number(err.data.existingId) || 0 : 0;
        if (!existing) throw err;
        id = existing;
      }
      const m = (await api.get<MaterialDetail>(`/materials/${id}`)).material;
      i.material = { id: m.id, name: m.name, spec: m.spec, priceUnit: m.priceUnit, stockUnit: m.stockUnit, unitsPerStock: m.unitsPerStock };
    }
    showToast({ message: '已新增', type: 'success' });
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3000 });
  } finally {
    adding.value = false;
  }
}

/** 合同单位和物资库的不一样时，不能照搬的数字留空，由人来填 */
function numbers(i: Row) {
  const m = i.material;
  const known = !!m && i.unit !== '';
  return {
    unitPrice: known && i.unit !== m.priceUnit ? '' : i.unitPrice,
    quantity: known && i.unit !== m.stockUnit ? (i.pieces && i.pieces.unit === m.stockUnit ? i.pieces.quantity : '') : i.quantity,
  };
}
const state = computed(() =>
  rows.value.map((i, n) => {
    if (i.off) return { problem: '', note: '' };
    const same = i.material ? rows.value.findIndex((x) => !x.off && x.material?.id === i.material!.id) : -1;
    const v = numbers(i);
    const first = same >= 0 && same < n ? rows.value[same]! : null;
    const samePrice = !!first && !!v.unitPrice && toScaled(numbers(first).unitPrice, 6) === toScaled(v.unitPrice, 6);
    const per = stockOf(i)?.per;
    const note =
      i.material && v.quantity !== '' && v.quantity === i.pieces?.quantity && v.unitPrice !== ''
        ? per && toScaled(per, 6) !== toScaled(i.material.unitsPerStock, 6)
          ? `合同是 1 ${i.material.stockUnit} = ${per} ${i.unit}，物资库里是 ${i.material.unitsPerStock} ${i.unit}，请确认是不是同一种`
          : ''
        : i.material && (v.unitPrice !== i.unitPrice || v.quantity !== i.quantity)
        ? `合同按"${i.unit}"算，物资库里单价按"${i.material.priceUnit}"、数量按"${i.material.stockUnit}"算，${v.unitPrice !== i.unitPrice ? '单价' : ''}${v.unitPrice !== i.unitPrice && v.quantity !== i.quantity ? '和' : ''}${v.quantity !== i.quantity ? '数量' : ''}要自己填`
        : '';
    const free = v.unitPrice !== '' && toScaled(v.unitPrice, 6) === 0n;
    return { problem: !i.material ? '还没选物资' : first && !samePrice ? `和第 ${same + 1} 项是同一种物资，但单价不一样。规格其实不同的请换一种；一样的请去掉一项，是赠送的可以把数量写进备注` : '', note: note || (free ? '单价是 0，按赠送处理' : '') || (first ? `和第 ${same + 1} 项一样，填单时数量会加在一起` : '') };
  }),
);
/** 同一种物资、同样单价的合成一项，数量相加 */
const merged = computed(() => {
  const list: ContractFill['items'] = [];
  for (const i of rows.value) {
    if (i.off || !i.material) continue;
    const v = numbers(i);
    const had = list.find((x) => x.material.id === i.material!.id);
    if (!had) list.push({ material: i.material, ...v });
    else had.quantity = had.quantity && v.quantity ? fromScaled(toScaled(had.quantity, 3)! + toScaled(v.quantity, 3)!, 3) : '';
  }
  return list;
});
const on = computed(() => rows.value.filter((i) => !i.off));
const left = computed(() => state.value.filter((s) => s.problem).length);

/** 按填进去的内容算出来的合计，和合同合计比 */
const sum = computed(() => {
  let t = (toScaled(r.value?.freight || '0', 2) ?? 0n) - (toScaled(r.value?.discount || '0', 2) ?? 0n);
  for (const i of on.value) {
    const fen = lineFen(i.unitPrice, i.quantity, '1');
    if (fen === null) return null;
    t += fen;
  }
  return t;
});
const totalOk = computed(() => (sum.value === null || !r.value?.total ? null : sum.value === toScaled(r.value.total, 2) && r.value.totalMatches !== false));

const diff = computed(() => (sum.value === null || !r.value?.total ? null : sum.value - toScaled(r.value.total, 2)!));

async function fill() {
  if (props.filled) {
    try {
      await showConfirmDialog({ title: '换成合同里的内容？', message: '现在填的物资、单价和数量会被换掉。', confirmButtonText: '换掉' });
    } catch {
      return;
    }
  }
  if (merged.value.length > 50) {
    showToast('一张单最多 50 种物资，请先去掉一些');
    return;
  }
  emit('fill', {
    supplier: supplier.value,
    items: merged.value,
    freight: r.value!.freight,
    discount: r.value!.discount,
    expectedOn: r.value!.expectedOn,
  });
  show.value = false;
  showToast({ message: '已填好，请再核对一遍', duration: 2500 });
}
const frequent = reactive({ suppliers: computed(() => props.form?.suppliers ?? []), materials: computed(() => props.form?.materials ?? []) });
</script>

<template>
  <van-cell-group inset class="entry">
    <van-cell title="上传合同，自动填单" label="PDF、Word 或照片，读完由你核对" icon="scan" is-link center @click="input?.click()" />
  </van-cell-group>
  <input ref="input" type="file" class="file" accept="application/pdf,.pdf,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document,image/jpeg,image/png,image/webp" @change="read" />

  <van-popup v-model:show="show" position="bottom" round closeable :close-on-click-overlay="false" class="picker reader">
    <div class="sheet-title">核对合同内容</div>
    <div v-if="reading" class="wait"><van-loading size="32" /><div>正在读合同，一般十几秒，页数多的要等半分钟以上…</div></div>
    <div v-else-if="failed" class="wait">
      <van-icon name="warning-o" size="36" color="#dc2626" />
      <div>{{ failed }}</div>
      <van-button round type="primary" @click="input?.click()">换一个文件</van-button>
    </div>
    <template v-else-if="r">
      <div class="picker-list body">
        <van-notice-bar v-if="r.source === 'ocr'" wrapable :scrollable="false">这份是图片，字是认出来的，可能认错。<b>规格、数量和单价请对着合同逐项核对。</b></van-notice-bar>
        <van-notice-bar v-if="r.truncated" wrapable :scrollable="false">合同页数太多，只读了前 8 页。</van-notice-bar>

        <div class="section-title">供应商</div>
        <div class="card">
          <b class="big">{{ r.supplier.name || '没读出来' }}</b>
          <div v-if="r.supplier.contact || r.supplier.phone" class="muted">{{ r.supplier.contact }} {{ r.supplier.phone }}</div>
          <div v-if="supplier" :class="blocked ? 'bad' : 'good'">
            <template v-if="blocked">{{ supplier.name }}已暂停合作或在黑名单里，不能选</template>
            <template v-else>✓ 用系统里的：{{ supplier.name }}</template>
          </div>
          <div v-else-if="r.supplier.name" class="todo">系统里没有这家</div>
          <div class="ops">
            <van-button v-if="!supplier && r.supplier.name" size="small" round type="primary" @click="chooseSupplier(true)">新增这家</van-button>
            <van-button size="small" round plain type="primary" @click="chooseSupplier(false)">{{ supplier ? '换一家' : '选已有的' }}</van-button>
          </div>
        </div>

        <div class="section-title">物资（读到 {{ rows.length }} 行，请数一下和合同是不是一样多）</div>
        <van-empty v-if="!rows.length" image-size="60" description="没有读出物资表格，请自己填写，或换一张更清楚的" />
        <div v-if="newOnes.length > 1" class="all"><van-button block round plain type="primary" :loading="adding" @click="addAll">把 {{ kinds.length }} 种新物资一起加进物资库</van-button></div>
        <div v-for="(i, n) in rows" :key="n" class="card" :class="{ off: i.off }">
          <div class="head">
            <div>
              <b class="big">{{ n + 1 }}. {{ i.name || '名称没读出来' }}</b>
              <div class="muted">{{ i.spec || '规格没读出来或没写' }}</div>
            </div>
            <button type="button" class="nav-link plain" @click="i.off = !i.off">{{ i.off ? '恢复' : '不要' }}</button>
          </div>
          <template v-if="!i.off">
            <div class="calc">
              <span :class="{ bad: !i.quantity }">{{ i.quantity ? comma(i.quantity) : '数量没读出来' }} {{ i.unit || '（单位没读出来）' }}</span> ×
              <span :class="{ bad: !i.unitPrice }">{{ i.unitPrice ? `${comma(i.unitPrice)} 元` : '单价没读出来' }}</span>
              <template v-if="i.amount"> = {{ comma(i.amount) }}</template>
            </div>
            <div v-if="i.pieces" class="muted">合同另写：{{ comma(i.pieces.quantity) }} {{ i.pieces.unit }}</div>
            <div v-if="i.matches === false" class="bad">数量 × 单价和合同上的金额对不上，请看清楚是哪个数字错了</div>
            <div v-if="i.material && !state[n]!.problem" class="good">✓ 用物资库里的：{{ i.material.name }} {{ i.material.spec }}</div>
            <div v-else class="todo">{{ i.material ? state[n]!.problem : '物资库里没有一模一样的' }}</div>
            <div v-if="state[n]!.note" class="todo">{{ state[n]!.note }}</div>
            <div class="ops">
              <van-button v-if="!i.material" size="small" round type="primary" :disabled="adding" @click="chooseMaterial(n, true)">新增这种</van-button>
              <van-button size="small" round plain type="primary" :disabled="adding" @click="chooseMaterial(n, false)">{{ i.material ? '换一种' : '选已有的' }}</van-button>
            </div>
          </template>
        </div>

        <div class="section-title">金额和其他</div>
        <div class="card facts">
          <div>合同合计：<b>{{ r.total ? comma(r.total) : '没读出来' }}</b></div>
          <div>按上面算出来：<b>{{ sum === null ? '缺数字，算不出来' : fenText(sum) }}</b></div>
          <div v-if="r.discount" class="todo">已减优惠 {{ comma(r.discount) }} 元。这是物资加运费比合同合计多出来的钱，合同里提到了优惠，所以会填到"优惠"里，请对着合同确认</div>
          <div v-if="totalOk" class="good">✓ {{ r.discount ? '减掉优惠后对得上' : '对得上' }}</div>
          <div v-else-if="totalOk === false" class="bad"><template v-if="diff">相差 {{ fenText(diff < 0n ? -diff : diff) }} 元。</template>对不上：可能读错了数字，或者漏了物资、运费。请仔细核对</div>
          <div v-if="r.freight">运费：{{ comma(r.freight) }} 元</div>
          <div v-if="freightClash" class="bad">合同写着卖方出运费，价格里却又列了运费，请和对方问清楚</div>
          <div v-if="r.freightNote" class="todo">合同写着：{{ r.freightNote }}{{ r.freight ? '' : '。要付运费的，请在单子里填上' }}</div>
          <div v-if="r.expectedOn">预计到货日：{{ r.expectedOn }}</div>
          <div class="muted">系统只读内容，不保存这份合同。</div>
        </div>
      </div>
      <div class="picker-foot">
        <van-button block round type="primary" :disabled="!on.length || !!left || blocked || adding" @click="fill">{{ left ? `还有 ${left} 行物资要处理` : '填进采购单' }}</van-button>
      </div>
    </template>
  </van-popup>
  <SupplierPicker v-model:show="supplierOpen" :frequent="frequent.suppliers" :preset="supplierPreset" @pick="supplier = $event" />
  <MaterialPicker v-model:show="materialOpen" :frequent="frequent.materials" :used="[]" :preset="materialPreset" @pick="rows[current]!.material = $event" />
</template>

<style scoped>
.entry {
  margin-top: 12px;
}
.entry :deep(.van-cell__title) {
  color: var(--xh-primary);
}
.file {
  display: none;
}
.reader {
  height: 92%;
}
.wait {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 60px 24px;
  text-align: center;
}
.body {
  background: #f5f6f8;
  padding-bottom: 16px;
}
.big {
  font-size: 16px;
  word-break: break-all;
}
.head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.head .nav-link {
  flex: none;
  align-self: flex-start;
}
.off {
  opacity: 0.5;
}
.off .nav-link {
  opacity: 1;
}
.calc {
  margin: 8px 0 4px;
  font-size: 16px;
}
.good {
  margin-top: 4px;
  color: #15803d;
}
.todo {
  margin-top: 4px;
  color: #b45309;
}
.bad {
  margin-top: 4px;
  color: #dc2626;
}
.calc .bad {
  margin: 0;
}
.ops {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.all {
  padding: 0 16px 12px;
}
.facts {
  line-height: 1.7;
}
</style>
