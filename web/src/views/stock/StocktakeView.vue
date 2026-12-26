<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import MaterialPicker from '../../components/MaterialPicker.vue';
import ReasonDialog from '../../components/ReasonDialog.vue';
import { api, ApiError, errorMessage } from '../../api';
import type { MaterialInfo } from '../../drafts';
import { fmtTime, takeTag } from '../../format';
import { fromScaled, toScaled } from '../../money';
import type { StocktakeDetail } from '../../types';

/** 盘点：仓管边数边填，填一个存一个；复核人看差异 */
const route = useRoute();
const id = computed(() => Number(route.params.id));
const d = ref<StocktakeDetail | null>(null);
const error = ref('');
interface Line {
  materialId: number;
  name: string;
  spec: string;
  unit: string;
  book: string;
  actual: string;
  reason: string;
  state: '' | 'saving' | 'failed';
  /** 改过还没存上的 */
  dirtyActual: boolean;
  dirtyReason: boolean;
}
const lines = ref<Line[]>([]);

async function load() {
  error.value = '';
  try {
    const r = await api.get<StocktakeDetail>(`/stock/takes/${id.value}`);
    d.value = r;
    if (r.can.count) {
      const clean = { state: '' as const, dirtyActual: false, dirtyReason: false };
      lines.value = [...r.items.map((i) => ({ ...i, ...clean })), ...r.rest.map((i) => ({ ...i, actual: '', reason: '', ...clean }))].sort((a, b) => a.name.localeCompare(b.name, 'zh') || a.spec.localeCompare(b.spec, 'zh'));
    }
  } catch (err) {
    error.value = errorMessage(err);
  }
}
onMounted(load);

// ---- 填数 ----
const q = ref('');
const only = ref(false);
/** 筛选"没填的"时，刚填好的先不消失，免得列表跳来跳去 */
const kept = ref(new Set<number>());
const shown = computed(() => {
  const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
  return lines.value.filter((l) => (!only.value || !l.actual || kept.value.has(l.materialId)) && words.every((w) => `${l.name} ${l.spec}`.toLowerCase().includes(w)));
});
function setOnly(v: boolean) {
  only.value = v;
  kept.value = new Set();
}
const filled = computed(() => lines.value.filter((l) => l.actual.trim()).length);
function diff(l: { book: string; actual: string }): bigint | null {
  const a = toScaled(l.actual, 3);
  return a === null ? null : a - toScaled(l.book, 3)!;
}
const diffText = (v: bigint) => (v > 0n ? '多 ' : '少 ') + fromScaled(v < 0n ? -v : v, 3);
const wrong = (l: Line) => !!l.actual.trim() && toScaled(l.actual, 3) === null;

let queue: Promise<unknown> = Promise.resolve();
/** 一个接一个地存。没存上的标出来，提交前再试一次 */
function save(l: Line) {
  queue = queue.then(async () => {
    if ((!l.dirtyActual && !l.dirtyReason) || wrong(l)) return;
    const body = { materialId: l.materialId, ...(l.dirtyActual ? { actual: l.actual } : {}), reason: l.reason };
    l.state = 'saving';
    l.dirtyActual = l.dirtyReason = false;
    try {
      const r = await api.put<{ items: Array<{ book: string }> }>(`/stock/takes/${id.value}/items`, { items: [body] });
      // 账面数取填数这一刻的
      if ('actual' in body) l.book = r.items[0]!.book;
      l.state = '';
    } catch (err) {
      if ('actual' in body) l.dirtyActual = true;
      l.dirtyReason = true;
      l.state = 'failed';
      showToast({ message: errorMessage(err), duration: 3000 });
      if (err instanceof ApiError && err.status === 409) await load();
    }
  });
  return queue;
}
function setActual(l: Line, v: string) {
  l.actual = v;
  l.dirtyActual = true;
  kept.value.add(l.materialId);
}
function setReason(l: Line, v: string) {
  l.reason = v;
  l.dirtyReason = true;
}
const retry = () => lines.value.filter((l) => l.dirtyActual || l.dirtyReason).forEach((l) => void save(l));
onMounted(() => window.addEventListener('online', retry));
onBeforeUnmount(() => {
  window.removeEventListener('online', retry);
  retry();
});

const materialOpen = ref(false);
function add(m: MaterialInfo) {
  q.value = '';
  setOnly(false);
  lines.value.unshift({ materialId: m.id, name: m.name, spec: m.spec, unit: m.stockUnit, book: m.stock ?? '0', actual: '', reason: '', state: '', dirtyActual: false, dirtyReason: false });
  window.scrollTo({ top: 0 });
}

// ---- 提交、复核 ----
const busy = ref('');
async function act(path: string, done: string, body: object = {}): Promise<boolean> {
  if (busy.value) return false;
  busy.value = path;
  try {
    await api.post(`/stock/takes/${id.value}/${path}`, body);
    showToast({ message: done, type: 'success' });
    await load();
    window.scrollTo({ top: 0 });
    return true;
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 5000 });
    return false;
  } finally {
    busy.value = '';
  }
}
async function submit() {
  const bad = lines.value.find(wrong);
  if (bad) return showToast({ message: `"${bad.name}"的实盘数请填数字，最多 3 位小数`, duration: 3000 });
  retry();
  await queue;
  if (lines.value.some((l) => l.dirtyActual || l.dirtyReason)) return showToast('有几种还没存上，请等有网了再提交');
  if (!filled.value) return showToast('还没有填实盘数');
  const rest = lines.value.length - filled.value;
  const off = lines.value.filter((l) => diff(l)).length;
  try {
    await showConfirmDialog({
      title: '提交复核？',
      message: `盘了 ${filled.value} 种，${off ? `${off} 种对不上` : '全都对得上'}。${rest ? `\n还有 ${rest} 种没填，这次不算，库存不变。` : ''}\n\n由总经理、财务或管理员复核后才调整库存。`,
      confirmButtonText: '提交',
    });
  } catch {
    return;
  }
  await act('submit', '已提交，等复核');
}
const different = computed(() => d.value?.items.filter((i) => i.diff !== '0') ?? []);
const same = computed(() => d.value?.items.filter((i) => i.diff === '0') ?? []);
const sameOpen = ref(false);
async function approve() {
  try {
    await showConfirmDialog({
      title: '确认调整库存？',
      message: different.value.length ? `${different.value.length} 种物资的库存会按差异调整。` : '全都对得上，不用调整库存。',
      confirmButtonText: '复核通过',
    });
  } catch {
    return;
  }
  await act('approve', '复核通过', { version: d.value!.version });
}
const returnOpen = ref(false);
const voidOpen = ref(false);
</script>

<template>
  <div class="page with-bar">
    <PageHeader title="盘点单" />
    <van-empty v-if="error && !d" image="error" :description="error" />
    <div v-else-if="!d" class="center-loading"><van-loading /></div>
    <template v-else>
      <div class="card head">
        <div class="line">
          <b>{{ d.docNo }}</b>
          <van-tag :type="takeTag[d.status]" size="large">{{ d.statusLabel }}</van-tag>
        </div>
        <div class="muted">{{ d.creator }} 开始 · {{ fmtTime(d.createdAt) }}</div>
        <div v-if="d.submitter && d.status !== 'counting'" class="muted">{{ d.submitter }} 提交 · {{ fmtTime(d.submittedAt) }}</div>
        <div v-if="d.reviewer" class="muted">{{ d.reviewer }} 复核 · {{ fmtTime(d.reviewedAt) }}</div>
        <div v-if="d.stockDocNo" class="muted">盘点调整单：{{ d.stockDocNo }}</div>
        <div v-if="d.returnReason" class="note">被退回：{{ d.returnReason }}。请把有问题的重新数一遍，再填一次。</div>
        <div v-if="d.voidReason" class="note">作废原因：{{ d.voidReason }}</div>
        <div v-if="d.selfCounted" class="note">这次盘点你也参与了，要由总经理、财务、管理员里的其他人来复核。</div>
      </div>

      <template v-if="d.can.count">
        <van-search v-model="q" placeholder="搜名称、规格" shape="round" />
        <div class="chips">
          <button type="button" class="chip" :class="{ on: !only }" @click="setOnly(false)">全部 {{ lines.length }} 种</button>
          <button type="button" class="chip" :class="{ on: only }" @click="setOnly(true)">没填的 {{ lines.length - filled }} 种</button>
        </div>
        <div class="add"><van-button block round plain type="primary" icon="plus" @click="materialOpen = true">仓库里有、这里没列出来的</van-button></div>
        <div v-for="l in shown" :key="l.materialId" class="card item">
          <div class="mname">{{ l.name }}</div>
          <div class="muted">{{ l.spec || '没填规格' }}</div>
          <div class="count">
            <span>账上 {{ l.book }} {{ l.unit }}</span>
            <label :class="{ bad: wrong(l) }">
              <input
                type="text"
                inputmode="decimal"
                maxlength="20"
                placeholder="实际数量"
                autocomplete="off"
                :value="l.actual"
                :aria-label="`${l.name} 实盘数`"
                @input="setActual(l, ($event.target as HTMLInputElement).value)"
                @change="save(l)"
              />
              <i>{{ l.unit }}</i>
            </label>
          </div>
          <div v-if="wrong(l)" class="danger-text">请填数字，最多 3 位小数</div>
          <template v-else-if="diff(l)">
            <div class="diff" :class="{ less: diff(l)! < 0n }">比账上{{ diffText(diff(l)!) }} {{ l.unit }}</div>
            <input type="text" class="reason" maxlength="200" placeholder="原因（可以不填）" :value="l.reason" :aria-label="`${l.name} 差异原因`" @input="setReason(l, ($event.target as HTMLInputElement).value)" @change="save(l)" />
          </template>
          <div v-else-if="l.actual.trim()" class="same">对得上</div>
          <button v-if="l.state === 'failed'" type="button" class="nav-link plain" @click="save(l)">没存上，点这里再试</button>
        </div>
        <van-empty v-if="!shown.length" image-size="80" :description="q ? '没有找到' : only ? '都填好了' : '账上还没有货。点上面的按钮，把仓库里现有的加进来'" />
      </template>

      <template v-else>
        <div class="section-title">对不上的（{{ different.length }} 种）</div>
        <van-cell-group v-if="different.length" inset>
          <van-cell v-for="i in different" :key="i.materialId" center>
            <template #title>
              <div class="mname">{{ i.name }}</div>
              <div class="muted">{{ i.spec || '没填规格' }}</div>
              <div v-if="i.reason" class="muted">原因：{{ i.reason }}</div>
            </template>
            <template #value>
              <div class="big" :class="{ less: i.diff.startsWith('-') }">{{ i.diff }} <small>{{ i.unit }}</small></div>
              <div class="small">账上 {{ i.book }}，实际 {{ i.actual }}</div>
              <div class="small">{{ i.counter }} 数的</div>
            </template>
          </van-cell>
        </van-cell-group>
        <van-cell-group v-else inset><van-cell title="全都对得上" /></van-cell-group>
        <van-cell-group v-if="same.length" inset class="more">
          <van-cell :title="`对得上的（${same.length} 种）`" is-link :arrow-direction="sameOpen ? 'up' : 'down'" @click="sameOpen = !sameOpen" />
          <template v-if="sameOpen">
            <van-cell v-for="i in same" :key="i.materialId" :title="[i.name, i.spec].filter(Boolean).join(' ')" :value="`${i.actual} ${i.unit}`" />
          </template>
        </van-cell-group>
        <div v-if="d.status === 'review'" class="hint">数完以后又领走、入库的不影响：复核通过时按差异加减，不是直接改成实际数量。</div>
      </template>

      <div class="section-title">操作记录</div>
      <van-cell-group inset>
        <van-cell v-for="l in d.logs" :key="l.id" :title="`${l.operator ?? '系统'} ${l.actionLabel}`" :label="[fmtTime(l.createdAt), l.reason && `原因：${l.reason}`].filter(Boolean).join('\n')" class="log" />
      </van-cell-group>
      <div v-if="d.can.void" class="actions"><van-button block round plain type="danger" @click="voidOpen = true">作废这次盘点</van-button></div>

      <div v-if="d.can.count" class="bottom-bar"><van-button round type="primary" :loading="busy === 'submit'" @click="submit">填好了，提交复核（{{ filled }} 种）</van-button></div>
      <div v-else-if="d.can.review" class="bottom-bar">
        <van-button round plain type="danger" :disabled="!!busy" @click="returnOpen = true">退回重盘</van-button>
        <van-button round type="primary" :loading="busy === 'approve'" @click="approve">复核通过</van-button>
      </div>
    </template>
    <MaterialPicker v-model:show="materialOpen" mode="stock" :frequent="[]" :used="lines.map((l) => l.materialId)" @pick="add" />
    <ReasonDialog v-model:show="returnOpen" title="退回重盘" hint="库存不变，仓管重新数过再提交。" confirm-text="退回" :action="(reason) => act('return', '已退回', { reason, version: d!.version })" />
    <ReasonDialog v-model:show="voidOpen" title="作废这次盘点" hint="库存不变，记录会保留。" confirm-text="作废" :action="(reason) => act('void', '已作废', { reason })" />
  </div>
</template>

<style scoped>
.head {
  line-height: 1.7;
}
.head b {
  font-size: 17px;
}
.line {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.note {
  margin-top: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  background: #fff7e6;
  color: #92400e;
  font-size: 14px;
}
.add {
  padding: 12px 12px 0;
}
.item {
  padding: 12px 16px;
}
.mname {
  font-size: 16px;
  font-weight: 600;
  word-break: break-all;
}
.count {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 8px;
  font-size: 15px;
}
.count label {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  width: 52%;
  height: 44px;
  padding: 0 10px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
}
.count label:focus-within {
  border-color: var(--xh-primary);
}
.count label.bad {
  border-color: var(--xh-danger);
}
.count i {
  flex: none;
  color: var(--xh-text-3);
  font-style: normal;
}
.count input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: none;
  color: var(--xh-text);
  font: inherit;
  font-size: 18px;
  font-weight: 600;
  text-align: right;
}
.count input::placeholder {
  font-size: 14px;
  font-weight: 400;
  color: #9ca3af;
}
.diff,
.same {
  margin-top: 8px;
  font-weight: 600;
  color: #15803d;
}
.same {
  font-weight: 400;
}
.diff.less,
.big.less {
  color: var(--xh-danger);
}
.reason {
  width: 100%;
  height: 40px;
  margin-top: 6px;
  padding: 0 10px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  outline: none;
  font: inherit;
  font-size: 15px;
}
:deep(.van-cell__title) {
  flex: 1.2;
  word-break: break-all;
}
.big {
  font-size: 19px;
  font-weight: 600;
  color: #15803d;
}
.big small {
  font-size: 13px;
  font-weight: 400;
}
.small {
  font-size: 12px;
}
.more {
  margin-top: 12px;
}
.log :deep(.van-cell__label) {
  white-space: pre-wrap;
}
</style>
