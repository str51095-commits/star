<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import CompareLine from '../../components/CompareLine.vue';
import ContractReader, { type ContractFill } from '../../components/ContractReader.vue';
import MaterialPicker from '../../components/MaterialPicker.vue';
import OrderFiles from '../../components/OrderFiles.vue';
import PriceHistory from '../../components/PriceHistory.vue';
import SupplierPicker from '../../components/SupplierPicker.vue';
import { api, ApiError, errorMessage } from '../../api';
import { clearLocal, loadLocal, newKey, saveLocal, type LocalDraft, type MaterialInfo } from '../../drafts';
import { fenText, lineFen, priceQuantity, comma, toScaled } from '../../money';
import { hasRole, session } from '../../session';
import type { Compare, OrderContent, OrderDetail, OrderFile, OrderForm, OrderStatus, Project } from '../../types';

const route = useRoute();
const router = useRouter();
const userId = session.me!.id;

const loading = ref(true);
const loadError = ref('');
const orderId = ref<number | null>(Number(route.params.id) || null);
const status = ref<OrderStatus>('draft');
const creator = ref('');
const rejectReason = ref<string | null>(null);
const files = ref<OrderFile[]>([]);
const filesEnabled = ref(false);
const form = ref<OrderForm | null>(null);

let clientKey = newKey();
let rev = 0;
const c = reactive<OrderContent>({
  projectId: null,
  supplierId: null,
  items: [],
  freight: '0',
  discount: '0',
  expectedOn: null,
  deliveryType: 'warehouse',
  address: '',
  receiver: '',
  remark: '',
  urgent: false,
  urgentReason: '',
});
const project = ref<LocalDraft['project']>(null);
const supplier = ref<LocalDraft['supplier']>(null);
const materials = reactive(new Map<number, MaterialInfo>());
const compares = reactive(new Map<number, Compare | null>());
/** 仓库还有多少 */
const stocks = reactive(new Map<number, string>());

const unitKey = (m: MaterialInfo) => `${m.priceUnit}|${m.stockUnit}|${m.unitsPerStock}`;
const isNew = computed(() => status.value === 'draft');

// ---------- 自动保存 ----------
type SaveState = 'idle' | 'saving' | 'saved' | 'offline';
const saveState = ref<SaveState>('idle');
const saveText = computed(() => ({ idle: '', saving: '保存中…', saved: '已自动保存 ✓', offline: '没网，先存在手机上' })[saveState.value]);
/** 正在把读出来的内容填进页面，不算修改 */
let filling = true;
let dirty = false;
let closed = false;
/** 已经离开这一页：还没传完的继续传，但不再动网址、不弹提示 */
let left = false;
/** 上次保存没收到回复：可能其实已经存上了 */
let unsure = false;
let timer: number | undefined;
let running: Promise<void> | null = null;

const localDraft = (): LocalDraft => ({
  userId,
  clientKey,
  id: orderId.value,
  rev,
  content: JSON.parse(JSON.stringify(c)) as OrderContent,
  project: project.value,
  supplier: supplier.value,
  materials: c.items.map((i) => materials.get(i.materialId)!).filter(Boolean),
  savedAt: Date.now(),
});

watch(
  c,
  () => {
    if (filling || closed) return;
    dirty = true;
    saveLocal(localDraft());
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void push(), 1200);
  },
  { deep: true, flush: 'sync' },
);

/** 把手机上的内容传到服务器。同一时间只传一次，传的过程中又改了就接着再传。 */
async function push(): Promise<void> {
  window.clearTimeout(timer);
  while (running) await running;
  if (!dirty || closed) return;
  running = (async () => {
    saveState.value = 'saving';
    dirty = false;
    const content = JSON.parse(JSON.stringify(c)) as OrderContent;
    try {
      if (orderId.value === null) {
        const r = await api.post<{ id: number; rev: number; existed: boolean }>('/orders', { clientKey, content });
        // 其实上次就建好了，只是没收到回复：再把现在的内容传一遍
        if (r.existed) dirty = true;
        clearLocal(userId, null);
        orderId.value = r.id;
        rev = r.rev;
        // 网址换成这张草稿的，刷新后还能接着填
        if (!left) window.history.replaceState({ ...window.history.state, current: `/orders/${r.id}/edit` }, '', `/orders/${r.id}/edit`);
      } else {
        rev = (await api.put<{ rev: number }>(`/orders/${orderId.value}`, { rev, content })).rev;
      }
      unsure = false;
      if (!dirty) clearLocal(userId, orderId.value);
      else {
        saveLocal(localDraft());
        timer = window.setTimeout(() => void push(), 300);
      }
      saveState.value = 'saved';
    } catch (err) {
      dirty = true;
      saveLocal(localDraft());
      saveState.value = 'offline';
      if (err instanceof ApiError && err.status === 0) unsure = true;
      if (unsure && err instanceof ApiError && err.status === 409 && err.data.rev === rev + 1) {
        // 上次其实存上了，版本号对齐后重传
        rev += 1;
        unsure = false;
        saveLocal(localDraft());
        timer = window.setTimeout(() => void push(), 0);
        return;
      }
      if (err instanceof ApiError && err.status !== 0 && err.status < 500) {
        saveState.value = 'idle';
        await onRejected(err);
      }
    }
  })();
  await running;
  running = null;
}

/** 服务器不收：单据状态变了，或者在别处改过 */
let asking = false;
async function onRejected(err: ApiError) {
  if (asking || left) return;
  if (err.status === 409 && typeof err.data.status === 'string') {
    closed = true;
    clearLocal(userId, orderId.value);
    showToast({ message: err.message, duration: 3000 });
    if (err.data.orderNo) await router.replace(`/o/${String(err.data.orderNo)}`);
    return;
  }
  if (err.status === 409) {
    asking = true;
    try {
      await showConfirmDialog({ title: '这张单在别处改过', message: '重新打开后会显示最新的内容，这里刚改的不保留。', confirmButtonText: '重新打开', cancelButtonText: '先看看' });
      dirty = false;
      clearLocal(userId, orderId.value);
      await load();
    } catch {
      // 先看看：下次修改时再问
    } finally {
      asking = false;
    }
    return;
  }
  if (err.status === 401) return;
  showToast({ message: err.message, duration: 3500 });
}

const retry = () => void push();
const onHide = () => document.visibilityState === 'hidden' && void push();
let retryTimer: number | undefined;
onMounted(() => {
  window.addEventListener('online', retry);
  document.addEventListener('visibilitychange', onHide);
  retryTimer = window.setInterval(() => saveState.value === 'offline' && void push(), 15000);
  void load();
});
onBeforeUnmount(() => {
  window.removeEventListener('online', retry);
  document.removeEventListener('visibilitychange', onHide);
  window.clearInterval(retryTimer);
  void push();
  left = true;
});

// ---------- 打开 ----------
function fill(d: Pick<LocalDraft, 'content' | 'project' | 'supplier' | 'materials'>) {
  filling = true;
  Object.assign(c, JSON.parse(JSON.stringify(d.content)));
  project.value = d.project;
  supplier.value = d.supplier;
  for (const m of d.materials) materials.set(m.id, m);
  filling = false;
}
/** 比内容，不管字段顺序（数据库会重排）和首尾空格 */
function sameContent(a: OrderContent, b: OrderContent): boolean {
  const flat = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(flat) : v && typeof v === 'object' ? Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => [k, flat(x)]) : typeof v === 'string' ? v.trim() : v;
  return JSON.stringify(flat(a)) === JSON.stringify(flat(b));
}
/** 存在手机上以后，那个项目可能结束了或者没有了：不能还显示着，提交时却说没选 */
async function projectGone(d: LocalDraft): Promise<boolean> {
  if (!d.project) return false;
  try {
    return !(await api.get<{ items: Project[] }>('/projects')).items.some((p) => p.id === d.project!.id);
  } catch {
    // 没网时先照原样填，提交时后端还会再查
    return false;
  }
}
async function useLocal(d: LocalDraft, currentRev = d.rev) {
  if (await projectGone(d)) {
    showToast({ message: `项目"${d.project!.name}"已经结束或者不在了，请重新选择`, duration: 4000 });
    d = { ...d, project: null, content: { ...d.content, projectId: null } };
  }
  clientKey = d.clientKey;
  rev = currentRev;
  fill(d);
  dirty = true;
  void push();
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    if (orderId.value === null) await openNew();
    else await openSaved(orderId.value);
    void refreshCompare();
  } catch (err) {
    loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
    filling = false;
  }
}

async function openNew() {
  const local = loadLocal(userId, null);
  try {
    form.value = await api.get<OrderForm>('/orders/form');
    filesEnabled.value = form.value.filesEnabled;
  } catch (err) {
    if (!local) throw err;
  }
  // 从项目的用料清单勾选过来的
  const want = Number(route.query.project) || 0;
  const lines = (want && Array.isArray(history.state?.lines) ? history.state.lines : []) as Array<MaterialInfo & { quantity: string }>;
  let resume = local !== null;
  if (local && lines.length) {
    try {
      await showConfirmDialog({ title: '上次有一张没填完', message: '上次没网时填的采购单还在这台手机上，没传上去。先填哪一张？', confirmButtonText: '填清单选的', cancelButtonText: '填上次的' });
      resume = false;
      clearLocal(userId, null);
    } catch {
      // 接着填上次的
    }
  }
  if (local && resume) {
    showToast('接着上次没填完的填');
    await useLocal(local);
    return;
  }
  const p = form.value?.prefs;
  if (p) {
    filling = true;
    project.value = p.project;
    Object.assign(c, { projectId: p.project?.id ?? null, deliveryType: p.deliveryType, address: p.address, receiver: p.receiver });
    filling = false;
  }
  // 从项目页面点过来的，用那个项目
  if (want && want !== c.projectId) {
    const w = (await api.get<{ items: Project[] }>('/projects')).items.find((x) => x.id === want);
    if (w) {
      project.value = { id: w.id, name: w.name };
      c.projectId = w.id;
    }
  }
  filling = true;
  for (const { quantity, ...m } of lines) {
    materials.set(m.id, m);
    c.items.push({ materialId: m.id, unitPrice: '', quantity, unitKey: unitKey(m) });
  }
  filling = false;
}

async function openSaved(id: number) {
  const local = loadLocal(userId, id);
  let d: OrderDetail;
  try {
    [d] = await Promise.all([
      api.get<OrderDetail>(`/orders/${id}`),
      api.get<OrderForm>('/orders/form').then((f) => {
        form.value = f;
      }),
    ]);
  } catch (err) {
    if (local && err instanceof ApiError && err.status === 0) {
      showToast('现在没网，先接着填手机上存的');
      status.value = 'draft';
      await useLocal(local);
      return;
    }
    throw err;
  }
  if (!d.can.edit || !d.content) {
    closed = true;
    clearLocal(userId, id);
    if (d.order.orderNo) await router.replace(`/o/${d.order.orderNo}`);
    else loadError.value = '这张单现在不能修改';
    return;
  }
  status.value = d.order.status;
  creator.value = d.order.creator;
  rejectReason.value = d.order.rejectReason;
  files.value = d.files ?? [];
  filesEnabled.value = d.filesEnabled;
  let keep = local !== null && local.rev === d.order.rev;
  if (local && !keep && !sameContent(local.content, d.content)) {
    try {
      await showConfirmDialog({
        title: '手机上有没传上去的内容',
        message: '上次没网时在这台手机上填的，和系统里的不一样。用哪一份？',
        confirmButtonText: '用手机上的',
        cancelButtonText: '用系统里的',
      });
      keep = true;
    } catch {
      keep = false;
    }
  }
  if (local && keep) {
    await useLocal(local, d.order.rev);
    return;
  }
  clearLocal(userId, id);
  dirty = false;
  rev = d.order.rev;
  fill({
    content: d.content,
    project: d.order.project,
    supplier: d.order.supplier,
    materials: d.items.map((i) => ({ id: i.materialId, name: i.name, spec: i.spec, priceUnit: i.priceUnit, stockUnit: i.stockUnit, unitsPerStock: i.unitsPerStock })),
  });
  for (const i of d.items) {
    compares.set(i.materialId, i.compare);
    if (i.stock !== null) stocks.set(i.materialId, i.stock);
  }
}

async function refreshCompare() {
  const ids = c.items.map((i) => i.materialId).filter((id) => !compares.has(id));
  if (!ids.length) return;
  try {
    const r = await api.get<{ items: Record<string, Compare>; stock: Record<string, string> }>(`/orders/compare?ids=${ids.join(',')}`);
    for (const id of ids) {
      compares.set(id, r.items[id] ?? null);
      stocks.set(id, r.stock[id] ?? '0');
    }
  } catch {
    // 没网时不显示对比，不影响填写
  }
}

// ---------- 选项目、供应商、物资 ----------
const projectOpen = ref(false);
const projects = ref<Project[]>([]);
const canManageProjects = computed(() => hasRole('gm', 'buyer', 'admin'));
async function openProjects() {
  projectOpen.value = true;
  try {
    projects.value = (await api.get<{ items: Project[] }>('/projects')).items;
  } catch (err) {
    showToast(errorMessage(err));
  }
}
function pickProject(p: Project) {
  project.value = { id: p.id, name: p.name };
  c.projectId = p.id;
  projectOpen.value = false;
}

const supplierOpen = ref(false);
function pickSupplier(s: { id: number; name: string; status: string }) {
  supplier.value = s;
  c.supplierId = s.id;
}

const materialOpen = ref(false);
/** 正在换第几种；-1 是新加一种 */
let picking = -1;
function openMaterial(n: number) {
  picking = n;
  materialOpen.value = true;
}
function pickMaterial(m: MaterialInfo) {
  materials.set(m.id, m);
  const item = { materialId: m.id, unitPrice: '', quantity: '', unitKey: unitKey(m) };
  if (picking < 0) c.items.push(item);
  else c.items[picking] = item;
  void refreshCompare();
}
const historyId = ref(0);

let contractFreight = '';
let contractDiscount = '';
/** 用合同里读出来的内容，换掉现在的供应商和物资；其他已经填好的不动 */
function fillFromContract(r: ContractFill) {
  if (r.supplier) pickSupplier(r.supplier);
  else {
    // 没选供应商时不能留着原来那家：物资是这份合同的，价格会记到别人名下
    supplier.value = null;
    c.supplierId = null;
  }
  for (const i of r.items) materials.set(i.material.id, i.material);
  c.items = r.items.map((i) => ({ materialId: i.material.id, unitPrice: i.unitPrice, quantity: i.quantity, unitKey: unitKey(i.material) }));
  // 换一份合同时，上一份合同的运费、优惠不能留着；自己填的不动
  if (r.freight || c.freight === contractFreight) c.freight = r.freight || '0';
  contractFreight = r.freight;
  if (r.discount || c.discount === contractDiscount) c.discount = r.discount || '0';
  contractDiscount = r.discount;
  if (r.expectedOn && !c.expectedOn) c.expectedOn = r.expectedOn;
  void refreshCompare();
}

// ---------- 金额 ----------
const lines = computed(() =>
  c.items.map((i) => {
    const m = materials.get(i.materialId)!;
    return {
      m,
      stock: stocks.get(i.materialId),
      /** 仓库里的就够用，不用买 */
      enough: (toScaled(i.quantity, 3) ?? 0n) > 0n && (toScaled(stocks.get(i.materialId) ?? '0', 3) ?? 0n) >= toScaled(i.quantity, 3)!,
      fen: lineFen(i.unitPrice, i.quantity, m.unitsPerStock),
      converted: m.priceUnit !== m.stockUnit ? priceQuantity(i.quantity, m.unitsPerStock) : null,
    };
  }),
);
const total = computed(() => {
  const t = lines.value.reduce((a, l) => a + (l.fen ?? 0n), toScaled(c.freight || '0', 2) ?? 0n) - (toScaled(c.discount || '0', 2) ?? 0n);
  return t > 0n ? t : 0n;
});
const isFree = (price: string) => toScaled(price, 6) === 0n;

// ---------- 日期 ----------
const dateOpen = ref(false);
const datePick = ref<string[]>([]);
const today = new Date();
const maxDate = new Date(today.getFullYear() + 2, 11, 31);
const ymd = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0'));
const inDays = (n: number) => ymd(new Date(today.getFullYear(), today.getMonth(), today.getDate() + n));
function openDate() {
  datePick.value = c.expectedOn ? c.expectedOn.split('-') : inDays(7);
  dateOpen.value = true;
}

// ---------- 提交 ----------
const busy = ref<'' | 'submit' | 'handoff'>('');
const error = ref('');

/** 先把最后的修改传上去，拿到最新的版本号 */
async function ready(): Promise<boolean> {
  if (orderId.value === null) dirty = true;
  await push();
  // 传的时候又有改动、或者要对齐版本号的，再传一次
  if (dirty && !closed && saveState.value !== 'idle') await push();
  if (closed) return false;
  if (dirty || orderId.value === null) {
    if (saveState.value === 'offline') error.value = '现在没有网，内容已经存在手机上。有网以后再提交。';
    return false;
  }
  return true;
}
async function send(kind: 'submit' | 'handoff', confirmDuplicate = false): Promise<void> {
  const r = await api.post<{ orderNo: string }>(`/orders/${orderId.value}/${kind}`, { rev, content: c, ...(kind === 'submit' ? { confirmDuplicate } : {}) });
  closed = true;
  clearLocal(userId, orderId.value);
  showToast({ message: kind === 'submit' ? '已提交，等审批' : '已交给采购员', type: 'success' });
  await router.replace(`/o/${r.orderNo}`);
}
async function finish(kind: 'submit' | 'handoff') {
  if (busy.value) return;
  error.value = '';
  busy.value = kind;
  try {
    if (!(await ready())) return;
    try {
      await send(kind);
    } catch (err) {
      const dup = err instanceof ApiError && Array.isArray(err.data.duplicates) ? (err.data.duplicates as Array<Record<'date' | 'user' | 'material' | 'quantity', string>>) : null;
      if (!dup) throw err;
      try {
        await showConfirmDialog({
          title: '7 天内买过一样的',
          message: `这个项目最近买过：\n${dup.map((d) => `${d.date.slice(5)} ${d.user}：${d.material}，${d.quantity}`).join('\n')}\n\n确定还要买吗？`,
          messageAlign: 'left',
          confirmButtonText: '继续提交',
          cancelButtonText: '再看看',
        });
      } catch {
        return;
      }
      await send(kind, true);
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) await onRejected(err);
    else error.value = err instanceof ApiError && err.status === 0 ? '网络不稳，不确定有没有提交成功。请稍等一下再点一次，不会重复提交。' : errorMessage(err);
  } finally {
    busy.value = '';
  }
}

/** 仓库够用的改成领用：从这张采购单里去掉，带着数量去填领用单 */
async function toIssue(n: number) {
  const i = c.items[n]!;
  const m = materials.get(i.materialId)!;
  try {
    await showConfirmDialog({
      title: '改为领用？',
      message: `仓库还有 ${stocks.get(m.id)} ${m.stockUnit}，够用。"${m.name}"会从这张采购单里去掉，带你去填领用单。`,
      confirmButtonText: '改为领用',
    });
  } catch {
    return;
  }
  const to = `/stock/new?${new URLSearchParams({ type: 'issue', material: String(m.id), quantity: i.quantity, ...(c.projectId ? { project: String(c.projectId) } : {}) })}`;
  // 只有这一种的，采购单就不用了
  if (c.items.length === 1 && !files.value.length) {
    try {
      await discard();
      await router.replace(to);
    } catch (err) {
      showToast(errorMessage(err));
    }
    return;
  }
  c.items.splice(n, 1);
  await router.push(to);
}

/** 删掉没提交过的草稿 */
async function discard() {
  window.clearTimeout(timer);
  while (running) await running;
  if (orderId.value !== null) await api.post(`/orders/${orderId.value}/delete`);
  closed = true;
  clearLocal(userId, orderId.value);
}
async function remove() {
  try {
    await showConfirmDialog({ title: '删除这张草稿？', message: '还没有提交过，删除后找不回来。', confirmButtonText: '删除', confirmButtonColor: '#dc2626' });
  } catch {
    return;
  }
  try {
    await discard();
    showToast({ message: '已删除', type: 'success' });
    await router.replace('/orders');
  } catch (err) {
    showToast(errorMessage(err));
  }
}
/** 上传附件前要先有这张草稿 */
async function ensureSaved(): Promise<number | null> {
  return (await ready()) ? orderId.value : null;
}
const title = computed(() => ({ to_fill: '补充采购单', rejected: '修改采购单', revising: '修改采购单' })[status.value as string] ?? '我要采购');
</script>

<template>
  <div class="page with-bar">
    <PageHeader :title="title">
      <template #right><span class="save" :class="saveState">{{ saveText }}</span></template>
    </PageHeader>
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="loadError" image="error" :description="loadError" />
    <template v-else>
      <van-notice-bar v-if="rejectReason" wrapable :scrollable="false" color="#b91c1c" background="#fef2f2">驳回原因：{{ rejectReason }}</van-notice-bar>
      <van-notice-bar v-else-if="status === 'to_fill'" wrapable :scrollable="false">{{ creator }} 请你补充供应商和价格，补好后提交审批。</van-notice-bar>
      <van-notice-bar v-else-if="status === 'revising'" wrapable :scrollable="false">改完要重新提交审批。</van-notice-bar>

      <ContractReader :form="form" :filled="c.items.length > 0" @fill="fillFromContract" />
      <van-cell-group inset class="group">
        <van-cell v-if="isNew && !c.items.length" title="从以前的单据复制（再来一单）" icon="replay" is-link to="/orders" />
        <van-cell title="项目" is-link :value="project?.name ?? '请选择'" :class="{ blank: !project }" @click="openProjects" />
        <van-cell title="供应商" is-link :value="supplier?.name ?? '请选择'" :class="{ blank: !supplier }" @click="supplierOpen = true" />
        <van-cell v-if="isNew" title="不知道供应商或价格？交给采购员补充" is-link class="handoff" @click="finish('handoff')" />
      </van-cell-group>

      <div v-for="(i, n) in c.items" :key="i.materialId" class="card item">
        <div class="head">
          <button type="button" class="mat" @click="openMaterial(n)">
            <span class="mname">{{ lines[n]!.m.name }}</span>
            <span class="muted">{{ lines[n]!.m.spec || '没填规格' }}</span>
          </button>
          <button type="button" class="del" aria-label="去掉这种物资" @click="c.items.splice(n, 1)"><van-icon name="cross" /></button>
        </div>
        <div class="nums">
          <label>
            <span>单价（元/{{ lines[n]!.m.priceUnit }}，含税）</span>
            <input v-model="i.unitPrice" inputmode="decimal" placeholder="0.00" maxlength="20" autocomplete="off" />
          </label>
          <label>
            <span>数量（{{ lines[n]!.m.stockUnit }}）</span>
            <input v-model="i.quantity" inputmode="decimal" placeholder="0" maxlength="20" autocomplete="off" />
          </label>
        </div>
        <div v-if="lines[n]!.stock !== undefined && lines[n]!.stock !== '0'" class="stock" :class="{ enough: lines[n]!.enough }">
          <span>仓库还有 {{ lines[n]!.stock }} {{ lines[n]!.m.stockUnit }}{{ lines[n]!.enough ? '，够用' : '' }}</span>
          <van-button v-if="lines[n]!.enough && isNew" size="small" round plain type="primary" @click="toIssue(n)">改为领用</van-button>
        </div>
        <CompareLine v-if="compares.has(i.materialId)" :price="i.unitPrice" :compare="compares.get(i.materialId)" @history="historyId = i.materialId" />
        <div v-if="isFree(i.unitPrice)" class="free">单价是 0，按赠送处理，不算进历史价格</div>
        <div class="sum">
          <span v-if="lines[n]!.converted" class="muted">{{ comma(lines[n]!.converted!) }} {{ lines[n]!.m.priceUnit }}</span>
          <span>小计 <b>{{ lines[n]!.fen === null ? '—' : fenText(lines[n]!.fen!) }}</b></span>
        </div>
      </div>
      <div class="add">
        <van-button block round plain type="primary" icon="plus" @click="openMaterial(-1)">{{ c.items.length ? '再加一种物资（同一供应商）' : '选择物资' }}</van-button>
      </div>

      <div class="section-title">其他</div>
      <van-cell-group inset>
        <van-field v-model="c.freight" label="运费（元）" inputmode="decimal" placeholder="没有就填 0" maxlength="20" input-align="right" />
        <van-field v-model="c.discount" label="优惠（元）" inputmode="decimal" placeholder="没有就填 0" maxlength="20" input-align="right" />
        <van-cell title="预计到货日" is-link :value="c.expectedOn ?? '请选择'" :class="{ blank: !c.expectedOn }" @click="openDate" />
        <van-cell title="收货地点">
          <van-radio-group v-model="c.deliveryType" direction="horizontal" class="radios">
            <van-radio name="warehouse">仓库</van-radio>
            <van-radio name="site">项目现场</van-radio>
          </van-radio-group>
        </van-cell>
        <van-field v-if="c.deliveryType === 'site'" v-model="c.address" label="现场地址" placeholder="送到哪里" maxlength="200" type="textarea" rows="1" autosize />
        <van-field v-model="c.receiver" label="收货人" placeholder="姓名，方便供应商联系" maxlength="50" />
        <van-field v-model="c.remark" label="备注" placeholder="没有就空着" maxlength="500" type="textarea" rows="1" autosize />
        <van-cell title="加急" center>
          <template #right-icon><van-switch v-model="c.urgent" size="24" /></template>
        </van-cell>
        <van-field v-if="c.urgent" v-model="c.urgentReason" label="加急原因" placeholder="必填" maxlength="200" type="textarea" rows="1" autosize />
      </van-cell-group>

      <OrderFiles :files="files" :enabled="filesEnabled" can-edit :ensure-id="ensureSaved" @change="files = $event" />

      <div v-if="isNew && (orderId || c.items.length)" class="remove"><button type="button" class="nav-link plain muted" @click="remove">删除草稿</button></div>

      <div class="bottom-bar">
        <div class="total">
          <div class="muted">合计（元）</div>
          <b>{{ fenText(total) }}</b>
          <div v-if="error" class="danger-text err">{{ error }}</div>
        </div>
        <van-button type="primary" round :loading="!!busy" @click="finish('submit')">提交审批</van-button>
      </div>
    </template>

    <van-popup v-model:show="projectOpen" position="bottom" round closeable class="picker projects">
      <div class="sheet-title">选择项目</div>
      <div class="picker-list">
        <van-cell v-for="p in projects" :key="p.id" :title="p.name" :label="p.isStock ? '先买进仓库、以后再分给项目' : undefined" clickable @click="pickProject(p)">
          <template v-if="p.id === c.projectId" #right-icon><van-icon name="success" color="#1677ff" /></template>
        </van-cell>
        <van-cell v-if="canManageProjects" title="去新增项目" icon="plus" is-link to="/projects" />
        <div v-else class="hint">没有你要的项目？请采购员或管理员新增。</div>
      </div>
    </van-popup>
    <SupplierPicker v-model:show="supplierOpen" :frequent="form?.suppliers ?? []" @pick="pickSupplier" />
    <MaterialPicker v-model:show="materialOpen" :frequent="form?.materials ?? []" :used="c.items.map((i) => i.materialId)" @pick="pickMaterial" />
    <PriceHistory v-model="historyId" />
    <van-popup v-model:show="dateOpen" position="bottom" round>
      <div class="chips quick">
        <button v-for="d in [3, 7, 15, 30]" :key="d" type="button" class="chip" @click="((c.expectedOn = inDays(d).join('-')), (dateOpen = false))">{{ d }} 天后</button>
      </div>
      <van-date-picker
        v-model="datePick"
        title="预计到货日"
        :min-date="today"
        :max-date="maxDate"
        @confirm="((c.expectedOn = datePick.join('-')), (dateOpen = false))"
        @cancel="dateOpen = false"
      />
    </van-popup>
  </div>
</template>

<style scoped>
.free {
  margin-top: 6px;
  font-size: 13px;
  color: #b45309;
}
.stock {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
  font-size: 14px;
  color: var(--xh-text-2);
}
.stock.enough {
  padding: 8px 12px;
  border-radius: 8px;
  background: #f0fdf4;
  color: #15803d;
}
.stock .van-button {
  flex: none;
}
.save {
  font-size: 12px;
  color: var(--xh-text-3);
}
.save.offline {
  color: #b45309;
}
.group {
  margin-top: 12px;
}
:deep(.van-cell__value) {
  flex: 2.4;
  color: var(--xh-text);
}
.van-cell.blank :deep(.van-cell__value) {
  color: #9ca3af;
}
.handoff {
  color: var(--xh-primary);
}
.head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.mat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  padding: 0;
  border: 0;
  background: none;
  color: var(--xh-text);
  font: inherit;
  font-size: 14px;
  text-align: left;
  word-break: break-all;
}
.mname {
  font-size: 17px;
  font-weight: 600;
}
.del {
  align-self: flex-start;
  padding: 6px;
  margin: -6px;
  border: 0;
  background: none;
  color: #9ca3af;
  font-size: 18px;
}
.nums {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  margin: 12px 0 8px;
}
.nums label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  font-size: 13px;
  color: var(--xh-text-3);
}
.nums input {
  width: 100%;
  height: 46px;
  padding: 0 12px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  background: #fff;
  color: var(--xh-text);
  font: inherit;
  font-size: 20px;
}
.nums input:focus {
  border-color: var(--xh-primary);
  outline: none;
}
.sum {
  display: flex;
  justify-content: flex-end;
  gap: 16px;
  margin-top: 8px;
  font-size: 14px;
}
.sum b {
  font-size: 17px;
}
.add {
  padding: 12px 16px 0;
}
.radios {
  justify-content: flex-end;
}
.radios :deep(.van-radio:last-child) {
  margin-right: 0;
}
.remove {
  padding: 16px;
  text-align: center;
}
.total {
  flex: 1.2;
  min-width: 0;
  font-size: 12px;
}
.total b {
  font-size: 20px;
  word-break: break-all;
}
.err {
  font-size: 13px;
  line-height: 1.4;
}
.projects {
  height: 70%;
}
.quick {
  padding: 16px 16px 4px;
}
</style>
