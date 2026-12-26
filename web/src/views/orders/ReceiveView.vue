<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import UploadPicker from '../../components/UploadPicker.vue';
import { api, errorMessage } from '../../api';
import { newKey } from '../../drafts';
import { fromScaled, toScaled } from '../../money';
import type { OrderDetail } from '../../types';

/** 验收一批货：实收多少、合格多少、不合格写原因，至少一张照片 */
const route = useRoute();
const router = useRouter();
const id = computed(() => Number(route.params.id));
const d = ref<OrderDetail | null>(null);
const error = ref('');
interface Line {
  itemId: number;
  name: string;
  spec: string;
  unit: string;
  quantity: string;
  awaiting: string;
  received: string;
  accepted: string;
  /** 合格数自己改过，就不再跟着实收数变 */
  touched: boolean;
  reason: string;
}
const lines = ref<Line[]>([]);
const form = reactive({ deliveredOn: '', remark: '' });
const photoIds = ref<number[]>([]);
const picker = ref<InstanceType<typeof UploadPicker>>();
// 一次验收只有一个编号：没网时多点几次也只算一次
const clientKey = newKey();

onMounted(async () => {
  try {
    const r = await api.get<OrderDetail>(`/orders/${id.value}`);
    if (!r.can.receive || !r.receiving) {
      error.value = r.receiving ? '这张单不用再验收了' : `这张单现在是"${r.order.statusLabel}"，付款以后才能验收`;
      return;
    }
    d.value = r;
    lines.value = r.receiving.items
      .filter((i) => i.awaiting !== '0')
      .map((i) => ({ itemId: i.id, name: i.name, spec: i.spec, unit: i.unit, quantity: i.quantity, awaiting: i.awaiting, received: '', accepted: '', touched: false, reason: '' }));
    form.deliveredOn = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  } catch (err) {
    error.value = errorMessage(err);
  }
});

function setReceived(l: Line, v: string) {
  l.received = v;
  if (!l.touched) l.accepted = v;
}
function setAccepted(l: Line, v: string) {
  l.accepted = v;
  l.touched = true;
}
function fillAll() {
  for (const l of lines.value) Object.assign(l, { received: l.awaiting, accepted: l.awaiting, touched: false, reason: '' });
}
/** 不合格多少；没填对时是 null */
function bad(l: Line): string | null {
  const r = toScaled(l.received || '0', 3);
  const a = toScaled(l.accepted || '0', 3);
  return r === null || a === null || a >= r ? null : fromScaled(r - a, 3);
}

const dateOpen = ref(false);
const datePick = ref<string[]>([]);
const maxDate = new Date();
const minDate = new Date(maxDate.getFullYear() - 1, 0, 1);
function openDate() {
  datePick.value = form.deliveredOn.split('-');
  dateOpen.value = true;
}

/** 提交前先看一遍，服务器还会再核对一次 */
function problem(): string {
  if (!lines.value.some((l) => toScaled(l.received || '0', 3))) return '请填写这次到了多少';
  for (const l of lines.value) {
    const r = toScaled(l.received || '0', 3);
    const a = toScaled(l.accepted || '0', 3);
    if (r === null || a === null) return `"${l.name}"的数量请填数字，最多 3 位小数`;
    if (r > toScaled(l.awaiting, 3)!) return `"${l.name}"只剩 ${l.awaiting} ${l.unit} 没到，实收数不能超过它`;
    if (a > r) return `"${l.name}"的合格数不能超过实收数`;
    if (a < r && !l.reason.trim()) return `"${l.name}"有不合格的，请写明原因`;
  }
  if (picker.value?.busy) return '照片还在上传，请稍等';
  if (!photoIds.value.length) return '每批到货至少拍 1 张照片';
  return '';
}
const saving = ref(false);
async function submit() {
  if (saving.value) return;
  const p = problem();
  if (p) {
    showToast({ message: p, duration: 3000 });
    return;
  }
  const site = d.value!.order.deliveryType === 'site';
  const got = lines.value.filter((l) => toScaled(l.received || '0', 3));
  const text = got.map((l) => `${l.name}：实收 ${l.received} ${l.unit}，合格 ${l.accepted || '0'}${bad(l) ? `，不合格 ${bad(l)}` : ''}`);
  const less = lines.value.some((l) => (toScaled(l.received || '0', 3) ?? 0n) < toScaled(l.awaiting, 3)!);
  try {
    await showConfirmDialog({
      title: '确认验收？',
      message: `${text.join('\n')}\n\n合格的自动${site ? '算到项目上' : '入库'}。${less ? '没到的算下次到货，到了再验收一次。' : ''}`,
      messageAlign: 'left',
      confirmButtonText: '确认验收',
    });
  } catch {
    return;
  }
  saving.value = true;
  try {
    await api.post(`/orders/${id.value}/deliveries`, {
      clientKey,
      ...form,
      deliveryType: d.value!.order.deliveryType,
      items: got.map((l) => ({ itemId: l.itemId, received: l.received, accepted: l.accepted || '0', reason: bad(l) ? l.reason : '' })),
      photoIds: photoIds.value,
    });
    showToast({ message: '验收好了', type: 'success' });
    await router.replace(`/o/${d.value!.order.orderNo}`);
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 4000 });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="page with-bar">
    <PageHeader title="到货验收" />
    <van-empty v-if="error" image="error" :description="error" />
    <div v-else-if="!d" class="center-loading"><van-loading /></div>
    <template v-else>
      <div class="card head">
        <b>{{ d.order.supplier?.name }}</b>
        <div class="muted">{{ d.order.project?.name }} · {{ d.order.orderNo }}</div>
        <div>{{ d.order.deliveryType === 'site' ? '送到项目现场：合格的直接算到这个项目，不用再办出库' : '送到仓库：合格的自动加到库存' }}</div>
      </div>
      <van-empty v-if="!d.filesEnabled" description="验收必须拍照，要先开通腾讯云 COS 才能上传" />
      <template v-else>
        <div class="fill"><van-button block round plain type="primary" icon="success" @click="fillAll">{{ lines.length > 1 ? '全到了，都合格' : '到齐了，都合格' }}</van-button></div>
        <div class="hint">没到齐的，自己填数量；这次没到的空着。</div>
        <div v-for="l in lines" :key="l.itemId" class="card item">
          <div class="mname">{{ l.name }}</div>
          <div class="muted">{{ l.spec || '没填规格' }}</div>
          <div class="rest">买了 {{ l.quantity }} {{ l.unit }}，还没到 <b>{{ l.awaiting }}</b> {{ l.unit }}</div>
          <div class="pair">
            <label>
              <span>实收</span>
              <input type="text" inputmode="decimal" maxlength="20" :value="l.received" :aria-label="`${l.name} 实收数`" @input="setReceived(l, ($event.target as HTMLInputElement).value)" />
              <i>{{ l.unit }}</i>
            </label>
            <label>
              <span>合格</span>
              <input type="text" inputmode="decimal" maxlength="20" :value="l.accepted" :aria-label="`${l.name} 合格数`" @input="setAccepted(l, ($event.target as HTMLInputElement).value)" />
              <i>{{ l.unit }}</i>
            </label>
          </div>
          <template v-if="bad(l)">
            <div class="danger-text bad">不合格 {{ bad(l) }} {{ l.unit }}</div>
            <van-field v-model="l.reason" type="textarea" rows="1" autosize maxlength="200" placeholder="不合格原因（必填），如：外皮破损" class="reason" />
          </template>
        </div>

        <div class="section-title">到货照片（至少 1 张）</div>
        <div class="card photos"><UploadPicker ref="picker" v-model="photoIds" :path="`/orders/${id}/photos`" label="拍照" photo-only /></div>

        <div class="section-title">其他</div>
        <van-cell-group inset>
          <van-cell title="到货日期" :value="form.deliveredOn" is-link @click="openDate" />
          <van-field v-model="form.remark" label="备注" type="textarea" rows="1" autosize maxlength="500" placeholder="可以不填" />
        </van-cell-group>

        <div class="bottom-bar">
          <van-button round type="primary" :loading="saving" @click="submit">确认验收</van-button>
        </div>
      </template>
    </template>
    <van-popup v-model:show="dateOpen" position="bottom" round>
      <van-date-picker v-model="datePick" title="到货日期" :min-date="minDate" :max-date="maxDate" @confirm="((form.deliveredOn = datePick.join('-')), (dateOpen = false))" @cancel="dateOpen = false" />
    </van-popup>
  </div>
</template>

<style scoped>
.head {
  line-height: 1.7;
  font-size: 15px;
}
.fill {
  padding: 0 12px;
}
.mname {
  font-size: 17px;
  font-weight: 600;
}
.rest {
  margin: 8px 0 12px;
  font-size: 15px;
}
.pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.pair label {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 48px;
  padding: 0 10px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  font-size: 15px;
}
.pair label:focus-within {
  border-color: var(--xh-primary);
}
.pair span,
.pair i {
  flex: none;
  color: var(--xh-text-3);
  font-style: normal;
}
.pair input {
  flex: 1;
  min-width: 0;
  width: 100%;
  border: 0;
  outline: none;
  background: none;
  color: var(--xh-text);
  font: inherit;
  font-size: 18px;
  font-weight: 600;
}
.bad {
  margin-top: 10px;
  font-weight: 600;
}
.reason {
  margin-top: 6px;
  padding: 10px;
  border: 1px solid #fecaca;
  border-radius: 8px;
}
.photos {
  margin-top: 0;
}
</style>
