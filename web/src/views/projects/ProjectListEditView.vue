<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import MaterialPicker from '../../components/MaterialPicker.vue';
import { api, ApiError, errorMessage } from '../../api';
import { newKey } from '../../drafts';
import { comma, toScaled } from '../../money';
import type { ListReadResult, ProjectDetail } from '../../types';

/** 上传清单 PDF → 服务器读出来 → 项目经理核对、改 → 保存成新的一版 */
const route = useRoute();
const router = useRouter();
const id = Number(route.params.id);

interface Row {
  key: number;
  group: string;
  name: string;
  spec: string;
  unit: string;
  quantity: string;
  /** 物资库里的哪一种；空的表示保存时新加 */
  material: { id: number; name: string; spec: string; stockUnit: string } | null;
  /** 单位和仓库不一样，等人换算：清单上原来写的 */
  was: string;
}
let nextKey = 0;
const rows = ref<Row[]>([]);
const project = ref<ProjectDetail | null>(null);
const error = ref('');
const dirty = ref(false);
const source = ref<ListReadResult['source'] | null>(null);
const truncated = ref(false);
const file = ref<File | null>(null);
let clientKey = newKey();

/** 对上了物资库、单位却不一样：数量清空，由人换算 */
function link(r: Row, m: Row['material']) {
  if (r.was && r.material && !r.quantity) {
    // 上次换算没填，先还原清单上的写法再对
    const [q, ...u] = r.was.split(' ');
    r.quantity = q!;
    r.unit = u.join(' ');
  }
  r.was = '';
  r.material = m;
  if (m && r.unit && m.stockUnit !== r.unit) {
    r.was = r.quantity ? `${r.quantity} ${r.unit}` : '';
    r.quantity = '';
  }
  if (m) r.unit = m.stockUnit;
}
function make(i: Pick<Row, 'group' | 'name' | 'spec' | 'unit' | 'quantity'>, m: Row['material']): Row {
  const r = reactive<Row>({ key: ++nextKey, group: i.group, name: i.name, spec: i.spec, unit: i.unit, quantity: i.quantity, material: null, was: '' });
  link(r, m);
  return r;
}

onMounted(async () => {
  try {
    const d = await api.get<ProjectDetail>(`/projects/${id}`);
    if (!d.can.editList) throw new ApiError(403, '不能修改这个项目的清单');
    project.value = d;
    rows.value = (d.list?.items ?? []).map((i) => make(i, { id: i.materialId, name: i.materialName, spec: '', stockUnit: i.unit }));
  } catch (err) {
    error.value = errorMessage(err);
  }
});

// ---------- 上传 ----------
const input = ref<HTMLInputElement>();
const reading = ref(false);
async function read() {
  const f = input.value?.files?.[0];
  if (!f) return;
  input.value!.value = '';
  if (f.size > 20 * 1024 * 1024) {
    showToast('文件太大，最多 20MB');
    return;
  }
  if (rows.value.length) {
    try {
      await showConfirmDialog({ title: '换成这份文件里的内容？', message: '下面现在的材料会被换掉，点"保存"以后才算数。领过多少不受影响。', confirmButtonText: '换掉' });
    } catch {
      return;
    }
  }
  reading.value = true;
  try {
    const r = await api.upload<ListReadResult>(`/projects/${id}/list/read`, f);
    rows.value = r.items.map((i) => make(i, i.match));
    source.value = r.source;
    truncated.value = r.truncated;
    file.value = f;
    dirty.value = true;
    clientKey = newKey();
    showToast(`读到 ${r.items.length} 种，请核对`);
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 4000 });
  } finally {
    reading.value = false;
  }
}

// ---------- 核对 ----------
const norm = (s: string) => s.toLowerCase().replace(/\s/g, '');
/** 每一行有什么问题；服务器保存时还会再查一遍 */
const problems = computed(() => {
  const seen = new Map<string, number>();
  return rows.value.map((r, n) => {
    if (!r.name.trim()) return '没有名称';
    if (!r.unit.trim()) return '没有单位';
    if (!r.quantity.trim()) return r.was ? `清单写的是 ${r.was}，仓库按"${r.unit}"算，请换算后填数量` : '没有数量';
    if (!toScaled(r.quantity, 3)) return '数量请填大于 0 的数字，最多 3 位小数';
    const k = r.material ? `#${r.material.id}` : norm(`${r.name}|${r.spec}`);
    const twin = seen.get(k);
    if (twin !== undefined) return `和第 ${twin + 1} 行是同一种，请合成一行`;
    seen.set(k, n);
    return '';
  });
});
const bad = computed(() => problems.value.filter(Boolean).length);
const fresh = computed(() => rows.value.filter((r) => !r.material).length);
const onlyBad = ref(false);
const shown = computed(() => rows.value.map((r, n) => ({ r, n })).filter(({ n }) => !onlyBad.value || problems.value[n]));
const linkText = (r: Row) => [r.material!.name, r.material!.spec].filter(Boolean).join(' ');
const differs = (r: Row) => !!r.material && norm(linkText(r)) !== norm(`${r.name}${r.spec}`);

// ---------- 改一行 ----------
const editing = ref<Row | null>(null);
const editOpen = ref(false);
const materialOpen = ref(false);
function edit(r: Row) {
  editing.value = r;
  editOpen.value = true;
}
function addRow() {
  onlyBad.value = false;
  const r = make({ group: rows.value.at(-1)?.group ?? '', name: '', spec: '', unit: '', quantity: '' }, null);
  rows.value.push(r);
  dirty.value = true;
  edit(r);
}
function removeRow() {
  rows.value = rows.value.filter((r) => r.key !== editing.value!.key);
  dirty.value = true;
  editOpen.value = false;
}
function pick(m: { id: number; name: string; spec: string; stockUnit: string }) {
  const r = editing.value!;
  if (!r.name) Object.assign(r, { name: m.name, spec: m.spec });
  link(r, { id: m.id, name: m.name, spec: m.spec, stockUnit: m.stockUnit });
  dirty.value = true;
}

// ---------- 保存 ----------
const saving = ref(false);
async function save() {
  if (saving.value) return;
  if (!rows.value.length) {
    showToast('清单里还没有材料');
    return;
  }
  if (bad.value) {
    onlyBad.value = true;
    showToast(`还有 ${bad.value} 行要处理`);
    return;
  }
  try {
    await showConfirmDialog({ title: '保存清单？', message: `共 ${rows.value.length} 种材料。${fresh.value ? `\n其中 ${fresh.value} 种物资库里还没有，会一起加进去，以后采购时能直接选到。` : ''}`, confirmButtonText: '保存' });
  } catch {
    return;
  }
  saving.value = true;
  try {
    await api.post(`/projects/${id}/list`, {
      clientKey,
      baseVersion: project.value!.list?.version ?? 0,
      items: rows.value.map((r) => ({ materialId: r.material?.id ?? null, group: r.group, name: r.name, spec: r.spec, unit: r.unit, quantity: r.quantity })),
    });
    dirty.value = false;
    let note = '已保存';
    if (file.value) {
      try {
        await api.upload(`/projects/${id}/list/file?name=${encodeURIComponent(file.value.name)}`, file.value);
      } catch (err) {
        note = `清单已保存，但原件没有传上去：${errorMessage(err)}`;
      }
    }
    showToast({ message: note, duration: note === '已保存' ? 2000 : 5000 });
    await router.replace(`/projects/${id}`);
  } catch (err) {
    showToast({ message: err instanceof ApiError && err.status === 0 ? '网络不稳，请稍等一下再点一次，不会重复保存' : errorMessage(err), duration: 4000 });
  } finally {
    saving.value = false;
  }
}
onBeforeRouteLeave(async () => {
  if (!dirty.value) return true;
  try {
    await showConfirmDialog({ title: '还没保存，要离开吗？', message: '离开后刚才的修改就没有了。', confirmButtonText: '离开', cancelButtonText: '接着改' });
    return true;
  } catch {
    return false;
  }
});
</script>

<template>
  <div class="page with-bar">
    <PageHeader title="用料清单" :back="`/projects/${id}`" />
    <van-empty v-if="error" image="error" :description="error" />
    <div v-else-if="!project" class="center-loading"><van-loading /></div>
    <template v-else>
      <div class="card">
        <div class="title">{{ project.project.name }}</div>
        <div class="muted tip">上传电子版的 PDF 读得最准，照片和扫描件也可以。清单要有"名称"和"采购量"（或"数量"）这两列；有采购量就按采购量算。</div>
        <van-button block round :plain="rows.length > 0" type="primary" icon="description-o" :loading="reading" loading-text="正在读，一般几秒，照片要久一些" @click="input?.click()">{{ rows.length ? '重新上传一份' : '选择清单文件' }}</van-button>
        <input ref="input" type="file" class="file" accept="application/pdf,.pdf,image/jpeg,image/png,image/webp" aria-label="选择清单文件" @change="read" />
      </div>
      <van-notice-bar v-if="source === 'ocr'" wrapable :scrollable="false">这份是图片，字是认出来的，可能认错。<b>请对着原件逐行核对名称、规格和数量。</b></van-notice-bar>
      <van-notice-bar v-if="truncated" wrapable :scrollable="false">文件页数太多，只读了前 8 页。</van-notice-bar>

      <template v-if="rows.length">
        <div class="chips">
          <button type="button" class="chip" :class="{ on: !onlyBad }" @click="onlyBad = false">全部 {{ rows.length }}</button>
          <button type="button" class="chip" :class="{ on: onlyBad }" @click="onlyBad = true">要处理 {{ bad }}</button>
        </div>
        <div class="hint">请数一下行数和清单是不是一样多。点一行可以改。{{ fresh ? `标"新"的 ${fresh} 种物资库里还没有，保存时会加进去；其实有、只是叫法不同的，点开选一下。` : '' }}</div>
        <van-cell-group inset>
          <template v-for="{ r, n } in shown" :key="r.key">
            <div v-if="r.group && (n === 0 || rows[n - 1]!.group !== r.group)" class="gname">{{ r.group }}</div>
            <van-cell is-link center class="item" @click="edit(r)">
              <template #title>
                <div class="name">{{ n + 1 }}. {{ r.name || '没有名称' }} <van-tag v-if="!r.material" type="primary" plain>新</van-tag></div>
                <div class="muted small">{{ r.spec }}</div>
                <div v-if="problems[n]" class="danger-text small">{{ problems[n] }}</div>
                <div v-else-if="differs(r)" class="ok small">对应物资库：{{ linkText(r) }}</div>
              </template>
              <template #value><b class="qty">{{ comma(r.quantity) || '—' }}</b> {{ r.unit }}</template>
            </van-cell>
          </template>
        </van-cell-group>
        <van-empty v-if="!shown.length" image-size="80" description="没有要处理的" />
      </template>
      <div class="actions"><van-button block round plain icon="plus" @click="addRow">{{ rows.length ? '加一行' : '不上传，自己一行一行填' }}</van-button></div>

      <div class="bottom-bar"><van-button round type="primary" :loading="saving" :disabled="!dirty || reading" @click="save">{{ bad ? `还有 ${bad} 行要处理` : '保存清单' }}</van-button></div>
    </template>

    <van-popup v-model:show="editOpen" position="bottom" round closeable class="picker edit">
      <template v-if="editing">
        <div class="sheet-title">改这一行</div>
        <div class="picker-list">
          <van-cell-group inset>
            <van-field v-model="editing.name" label="名称" type="textarea" rows="1" autosize maxlength="100" placeholder="清单上的名称" @update:model-value="dirty = true" />
            <van-field v-model="editing.spec" label="规格" type="textarea" rows="1" autosize maxlength="150" placeholder="可以不填" @update:model-value="dirty = true" />
            <van-field v-model="editing.unit" label="单位" maxlength="10" :readonly="!!editing.material" :placeholder="editing.material ? '' : '米、块、个…'" @update:model-value="dirty = true" />
            <van-field v-model="editing.quantity" label="数量" inputmode="decimal" maxlength="20" placeholder="按采购量填" :error="!!editing.was && !editing.quantity" @update:model-value="dirty = true" />
          </van-cell-group>
          <div v-if="editing.was" class="hint">清单上写的是 {{ editing.was }}，仓库里这种物资按"{{ editing.unit }}"算，请换算后填。</div>
          <div class="section-title">对应物资库里的哪一种</div>
          <div class="card link">
            <template v-if="editing.material">
              <b>{{ linkText(editing) }}</b>
              <div class="muted small">领了多少，按这一种来算。单位跟仓库一样，不能改。</div>
            </template>
            <template v-else>
              <b>新物资</b>
              <div class="muted small">保存时按上面的名称、规格和单位加进物资库。如果已经买过、只是叫法不同，请选已有的，不然领用会对不上。</div>
            </template>
            <div class="ops">
              <van-button size="small" round plain type="primary" @click="materialOpen = true">{{ editing.material ? '换一种' : '选已有的' }}</van-button>
              <van-button v-if="editing.material" size="small" round plain @click="link(editing, null), (dirty = true)">当成新物资</van-button>
            </div>
          </div>
          <div class="actions two">
            <van-button round plain type="danger" @click="removeRow">去掉这一行</van-button>
            <van-button round type="primary" @click="editOpen = false">好了</van-button>
          </div>
        </div>
      </template>
    </van-popup>
    <MaterialPicker v-model:show="materialOpen" mode="stock" :frequent="[]" :used="[]" @pick="pick" />
  </div>
</template>

<style scoped>
.title {
  font-size: 18px;
  font-weight: 600;
  word-break: break-all;
}
.tip {
  margin: 8px 0 14px;
  font-size: 14px;
  line-height: 1.6;
}
.file {
  display: none;
}
.gname {
  padding: 12px 16px 4px;
  font-size: 13px;
  color: var(--xh-text-3);
}
.item :deep(.van-cell__title) {
  flex: 2.4;
  word-break: break-all;
}
.item :deep(.van-cell__value) {
  flex: 1;
}
.name {
  font-size: 16px;
  font-weight: 500;
}
.small {
  font-size: 13px;
}
.ok {
  color: #15803d;
}
.qty {
  font-size: 17px;
  color: var(--xh-text);
}
.link {
  word-break: break-all;
}
.ops {
  display: flex;
  gap: 10px;
  margin-top: 12px;
}
.two {
  flex-direction: row;
  gap: 12px;
}
.edit :deep(.van-field__label) {
  flex: none;
  width: 3.5em;
}
.two .van-button {
  flex: 1;
}
</style>
