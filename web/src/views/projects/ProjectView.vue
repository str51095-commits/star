<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, ApiError, errorMessage } from '../../api';
import { fmtRelative, fmtTime, orderTag, requestTag } from '../../format';
import { comma, fromScaled, toScaled } from '../../money';
import { usePagedList } from '../../paged';
import { hasRole } from '../../session';
import type { ListItem, OrderRow, ProjectDetail, StockRequestRow } from '../../types';

const route = useRoute();
const router = useRouter();
const id = Number(route.params.id);
const d = ref<ProjectDetail | null>(null);
const error = ref('');
async function load() {
  error.value = '';
  try {
    d.value = await api.get<ProjectDetail>(`/projects/${id}`);
  } catch (err) {
    error.value = errorMessage(err);
  }
}
onMounted(load);

// ---------- 三个标签：清单、领用、采购单 ----------
const tab = ref(['issue', 'orders'].includes(String(route.query.tab)) ? String(route.query.tab) : 'list');
const requests = usePagedList<StockRequestRow>(() => `/stock/requests?scope=all&project=${id}`);
const orders = usePagedList<OrderRow>(() => `/orders?scope=all&project=${id}`);
const loaded = new Set<string>();
function openTab(t: string) {
  if (loaded.has(t)) return;
  loaded.add(t);
  if (t === 'issue') void requests.reload();
  if (t === 'orders') void orders.reload();
}
openTab(tab.value);
watch(tab, (t) => {
  void router.replace({ query: t === 'list' ? {} : { tab: t } });
  openTab(t);
});

// ---------- 清单 ----------
const items = computed(() => d.value?.list?.items ?? []);
const enough = (i: ListItem) => i.state === 'done' || i.state === 'over';
const FILTERS = [
  { key: 'all', label: '全部', test: () => true },
  { key: 'todo', label: '没领够', test: (i: ListItem) => !enough(i) },
  { key: 'short', label: '没买够', test: (i: ListItem) => i.short !== '0' },
  { key: 'done', label: '已领用', test: enough },
  { key: 'over', label: '超出清单', test: (i: ListItem) => i.state === 'over' },
];
const filter = ref('all');
const q = ref('');
const shown = computed(() => {
  const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
  const f = FILTERS.find((x) => x.key === filter.value)!;
  return items.value.filter((i) => f.test(i) && words.every((w) => `${i.name} ${i.spec} ${i.materialName}`.toLowerCase().includes(w)));
});
const groups = computed(() => {
  const out: Array<{ name: string; items: ListItem[] }> = [];
  for (const i of shown.value) {
    if (out.at(-1)?.name === i.group) out.at(-1)!.items.push(i);
    else out.push({ name: i.group, items: [i] });
  }
  return out;
});

const picked = reactive(new Set<number>());
const chosen = computed(() => items.value.filter((i) => picked.has(i.seq)));
/** 选中的里面仓库有货的，才能领 */
const inStock = computed(() => chosen.value.filter((i) => i.stock !== '0').length);
const allOn = computed(() => shown.value.length > 0 && shown.value.every((i) => picked.has(i.seq)));
function toggleAll() {
  const on = allOn.value;
  for (const i of shown.value) if (on) picked.delete(i.seq);
    else picked.add(i.seq);
}
/** 还差的，仓库里现有的就够领 */
const stockEnough = (i: ListItem) => i.short !== '0' && toScaled(i.stock, 3)! >= toScaled(i.short, 3)!;
/** 买了多少、差多少，一句话说清楚 */
function bought(i: ListItem): string {
  if (i.bought === null) return '和下面的同一种物资合在一起算';
  const parts = [i.bought === '0' ? '还没买' : `已买 ${comma(i.bought)} ${i.unit}`];
  if (i.coming !== '0') parts.push(i.coming === i.bought ? '都没到' : `${comma(i.coming)} 没到`);
  if (i.short === '0') return i.bought === '0' ? '够了，不用买' : parts.join('，');
  return [...parts, `还差 ${comma(i.short)}`, ...(stockEnough(i) ? ['仓库的够领'] : [])].join('，');
}
function toggle(i: ListItem) {
  if (!d.value?.can.issue) return;
  if (picked.has(i.seq)) picked.delete(i.seq);
  else picked.add(i.seq);
}
function goIssue() {
  // 合并过的物资可能在清单里占两行，领用时算一种
  const lines = new Map<number, { id: number; name: string; spec: string; unit: string; stock: string; list: { need: string; issued: string } }>();
  for (const i of items.value) {
    if (!picked.has(i.seq) || i.stock === '0' || lines.has(i.materialId)) continue;
    const same = items.value.filter((x) => x.materialId === i.materialId);
    const sum = (f: (x: ListItem) => bigint) => fromScaled(same.reduce((a, x) => a + f(x), 0n), 3);
    lines.set(i.materialId, { id: i.materialId, name: i.name, spec: i.spec, unit: i.unit, stock: i.stock, list: { need: sum((x) => toScaled(x.quantity, 3)!), issued: sum((x) => toScaled(x.issued, 3)! + toScaled(x.pending, 3)!) } });
  }
  if (lines.size > 50) {
    showToast('一张领用单最多 50 种，请分两次领');
    return;
  }
  const none = chosen.value.length - inStock.value;
  if (none) showToast({ message: `有 ${none} 种仓库没有，没带过去`, duration: 3000 });
  void router.push({ path: '/stock/new', query: { type: 'issue', project: id }, state: { lines: [...lines.values()] } });
}
/** 选中的直接开采购单，数量先填上还差的 */
function goBuy() {
  const lines = new Map<number, { id: number; name: string; spec: string; priceUnit: string; stockUnit: string; unitsPerStock: string; quantity: string }>();
  for (const i of chosen.value) {
    if (lines.has(i.materialId)) continue;
    // 同一种物资占两行的，差多少记在最后一行。单位改过的没法直接用，留空让人填
    const short = items.value.find((x) => x.materialId === i.materialId && x.bought !== null && x.unit === i.buy.stockUnit)?.short ?? '0';
    lines.set(i.materialId, { id: i.materialId, ...i.buy, quantity: short === '0' ? '' : short });
  }
  if (lines.size > 50) {
    showToast('一张采购单最多 50 种，请分两次买');
    return;
  }
  void router.push({ path: '/order/new', query: { project: id }, state: { lines: [...lines.values()] } });
}

// ---------- 项目经理、结束 ----------
const managerOpen = ref(false);
const managerActions = computed(() => [
  ...(d.value?.managers ?? []).map((m) => ({ name: m.name, value: m.id as number | null, color: m.id === d.value?.project.managerId ? '#1677ff' : undefined })),
  ...(d.value?.project.managerId ? [{ name: '不指定', value: null as number | null, color: undefined }] : []),
]);
function chooseManager() {
  if (!managerActions.value.length) {
    showToast({ message: '还没有人是"项目经理"岗位。请先到首页的"员工管理"里，给他加上这个角色', duration: 4000 });
    return;
  }
  managerOpen.value = true;
}
async function setManager(a: { value?: number | null }) {
  try {
    await api.post(`/projects/${id}/manager`, { userId: a.value ?? null });
    showToast({ message: '已保存', type: 'success' });
    await load();
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3000 });
  }
}
/** 改名、标记结束：和能新增项目的是同一批人 */
const canManage = hasRole('gm', 'buyer', 'admin');
const renameOpen = ref(false);
const newName = ref('');
function openRename() {
  newName.value = d.value!.project.name;
  renameOpen.value = true;
}
async function beforeRename(action: string) {
  if (action !== 'confirm') return true;
  if (!newName.value.trim()) {
    showToast('请填写项目名称');
    return false;
  }
  try {
    await api.post(`/projects/${id}/name`, { name: newName.value });
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3000 });
    return false;
  }
  showToast({ message: '已改名', type: 'success' });
  await load();
  return true;
}
async function toggleEnd() {
  const p = d.value!.project;
  const ending = p.status === 'active';
  if (ending) {
    try {
      await showConfirmDialog({ title: '标记为已结束？', message: `"${p.name}"以后填单时选不到，以前的单据不受影响。需要时可以恢复。`, confirmButtonText: '已结束' });
    } catch {
      return;
    }
  }
  const send = (confirmed = false) => api.post(`/projects/${id}/${ending ? 'end' : 'reopen'}`, { confirmed });
  try {
    try {
      await send();
    } catch (err) {
      if (!(err instanceof ApiError) || typeof err.data.unfinished !== 'string') throw err;
      try {
        await showConfirmDialog({ title: '还有没办完的', message: `${err.data.unfinished}。结束以后这些单还能接着办，但不能再给这个项目新采购、新领用。`, confirmButtonText: '还是结束', cancelButtonText: '先不结束' });
      } catch {
        return;
      }
      await send(true);
    }
    picked.clear();
    await load();
  } catch (err) {
    showToast(errorMessage(err));
  }
}
</script>

<template>
  <div class="page" :class="{ 'with-bar': picked.size && tab === 'list' }">
    <PageHeader title="项目" back="/projects" />
    <van-empty v-if="error" image="error" :description="error" />
    <div v-else-if="!d" class="center-loading"><van-loading /></div>
    <template v-else>
      <div class="card">
        <div class="line">
          <div class="title">{{ d.project.name }}</div>
          <van-tag v-if="d.project.status === 'ended'" size="large">已结束</van-tag>
          <button v-if="canManage && !d.project.isStock" type="button" class="nav-link plain rename" @click="openRename">改名</button>
        </div>
        <div class="line mgr">
          <span>项目经理：<b>{{ d.project.manager ?? '还没指定' }}</b></span>
          <button v-if="d.can.assign" type="button" class="nav-link plain" @click="chooseManager">{{ d.project.manager ? '换人' : '指定' }}</button>
        </div>
      </div>

      <div v-if="d.spending" class="card spend">
        <div class="muted">一共付出去（只有总经理、管理员和财务能看到）</div>
        <div class="total">{{ comma(d.spending.total) }} <small>元</small></div>
        <dl>
          <dt>采购付款（已减退款）</dt>
          <dd>{{ comma(d.spending.paid) }}</dd>
          <dt>费用（预支、垫付、应酬）</dt>
          <dd>{{ comma(d.spending.expenses) }}</dd>
          <dt>批准的采购单 {{ d.spending.orders }} 张，合计</dt>
          <dd>{{ comma(d.spending.approved) }}</dd>
        </dl>
      </div>
      <div v-if="d.spending && !d.project.isStock" class="card">
        <div class="line used">
          <span>用掉的材料大约值</span>
          <b>{{ comma(d.spending.used) }} 元</b>
        </div>
        <div class="muted small">领走的和直接送到现场的数量 × 平均买价，从仓库备货领的也算。和上面付出去的钱是两回事，不要加在一起。<template v-if="d.spending.unpriced">有 {{ d.spending.unpriced }} 种没有买价，没算进去。</template></div>
      </div>

      <van-tabs v-model:active="tab" class="tabs">
        <van-tab title="用料清单" name="list" />
        <van-tab title="领用记录" name="issue" />
        <van-tab title="采购单" name="orders" />
      </van-tabs>

      <template v-if="tab === 'list'">
        <template v-if="d.list">
          <div class="line about">
            <span class="muted">共 {{ items.length }} 种，{{ items.filter(enough).length }} 种已领用</span>
            <router-link v-if="d.can.editList" :to="`/projects/${id}/list`" class="nav-link">修改或重新上传</router-link>
          </div>
          <van-search v-model="q" placeholder="在清单里找：名称、规格" shape="round" />
          <div class="chips">
            <button v-for="f in FILTERS" :key="f.key" type="button" class="chip" :class="{ on: filter === f.key }" @click="filter = f.key">{{ f.label }} {{ items.filter(f.test).length }}</button>
          </div>
          <div v-if="d.can.issue && shown.length" class="line about">
            <span class="muted">{{ picked.size ? `已选 ${picked.size} 种` : '勾选后采购或领用' }}</span>
            <button type="button" class="nav-link plain" @click="toggleAll">{{ allOn ? '全不选' : `全选这 ${shown.length} 种` }}</button>
          </div>
          <template v-for="(g, n) in groups" :key="n">
            <div class="section-title">{{ g.name || '材料' }}</div>
            <van-cell-group inset>
              <van-cell v-for="i in g.items" :key="i.seq" :clickable="d.can.issue" center class="item" @click="toggle(i)">
                <template v-if="d.can.issue" #icon>
                  <van-checkbox :model-value="picked.has(i.seq)" class="box" :aria-label="`选中 ${i.name}`" />
                </template>
                <template #title>
                  <div class="name">{{ i.name }}</div>
                  <div class="muted spec">{{ i.spec }}</div>
                  <div class="state">
                    <van-tag v-if="i.state === 'done'" type="success" size="medium">已领用</van-tag>
                    <van-tag v-else-if="i.state === 'over'" type="danger" size="medium">超出清单 {{ comma(i.over!) }} {{ i.unit }}</van-tag>
                    <span :class="{ got: i.state === 'partial' }">{{ i.state === 'none' ? '未领' : '已领' }} {{ i.state === 'none' ? '' : `${comma(i.issued)} / ` }}{{ comma(i.quantity) }} {{ i.unit }}</span>
                  </div>
                  <div class="small buy" :class="{ lack: i.short !== '0' && !stockEnough(i) }">{{ bought(i) }}<van-tag v-if="i.overBought" type="danger" plain size="medium">比清单多买 {{ comma(i.overBought) }}</van-tag></div>
                  <div class="muted small">仓库{{ i.stock === '0' ? '没有' : `有 ${comma(i.stock)} ${i.unit}` }}{{ i.pending !== '0' ? `，${comma(i.pending)} ${i.unit}等仓管确认` : '' }}</div>
                </template>
              </van-cell>
            </van-cell-group>
          </template>
          <van-empty v-if="!shown.length" image-size="80" description="没有" />
          <div v-if="d.can.issue" class="hint">勾选材料后，可以直接采购或者领用。采购时数量先填好还差的，可以改。等审批的也算已买；直接送到现场的，验收后算已领。</div>
        </template>
        <template v-else>
          <van-empty description="还没有用料清单" />
          <div v-if="d.can.editList" class="actions"><van-button block round type="primary" :to="`/projects/${id}/list`">上传用料清单</van-button></div>
          <div v-else class="hint">由这个项目的项目经理上传。</div>
        </template>

        <template v-if="d.extra.length">
          <div class="section-title">{{ d.list ? '清单以外领的' : '已经领的' }}</div>
          <van-cell-group inset>
            <van-cell v-for="(i, n) in d.extra" :key="n" :title="i.name" :label="i.spec || undefined" :value="`${comma(i.issued)} ${i.unit}`" center :to="`/materials/${i.materialId}`" />
          </van-cell-group>
        </template>
        <template v-if="d.files.length">
          <div class="section-title">清单原件</div>
          <van-cell-group inset>
            <van-cell v-for="f in d.files" :key="f.id" :label="fmtTime(f.at)">
              <template #title><a :href="`/api/attachments/${f.id}`" target="_blank" class="nav-link">{{ f.name }}</a></template>
            </van-cell>
          </van-cell-group>
        </template>
        <div class="section-title">操作记录</div>
        <van-cell-group inset>
          <van-cell v-for="l in d.logs" :key="l.id" :title="`${l.operator ?? '系统'} ${l.label}${l.note ? `：${l.note}` : ''}`" :label="fmtTime(l.at)" />
          <van-cell v-if="!d.logs.length" title="没有" />
        </van-cell-group>
        <div v-if="canManage && !d.project.isStock" class="actions"><van-button block round plain @click="toggleEnd">{{ d.project.status === 'active' ? '标记已结束' : '恢复为进行中' }}</van-button></div>
      </template>

      <template v-else-if="tab === 'issue'">
        <van-list :loading="requests.loading.value" :finished="requests.finished.value" :immediate-check="false" @load="requests.more()">
          <router-link v-for="r in requests.items.value" :key="r.id" :to="`/stock/requests/${r.id}`" class="card row">
            <div class="line">
              <b>{{ r.typeLabel }} · {{ r.creator }}</b>
              <van-tag :type="requestTag[r.status]" size="medium">{{ r.statusLabel }}</van-tag>
            </div>
            <div v-for="(l, n) in r.lines.slice(0, 4)" :key="n">{{ l.name }}：{{ comma(l.quantity) }} {{ l.unit }}</div>
            <div v-if="r.lines.length > 4" class="muted">等 {{ r.lines.length }} 种</div>
            <div class="muted small">{{ fmtRelative(r.createdAt) }} · {{ r.docNo }}</div>
          </router-link>
        </van-list>
        <van-empty v-if="!requests.loading.value && !requests.items.value.length" :description="requests.error.value || '还没有领用或退库'" />
        <div v-if="d.can.issue" class="actions"><van-button block round plain type="primary" :to="`/stock/new?type=issue&project=${id}`">领清单以外的物资</van-button></div>
      </template>

      <template v-else>
        <div v-if="d.can.issue" class="actions"><van-button block round type="primary" icon="add-o" :to="`/order/new?project=${id}`">给这个项目采购</van-button></div>
        <van-list :loading="orders.loading.value" :finished="orders.finished.value" :immediate-check="false" @load="orders.more()">
          <router-link v-for="o in orders.items.value" :key="o.id" :to="`/o/${o.orderNo}`" class="card row">
            <div class="line">
              <b>{{ o.summary }}</b>
              <van-tag :type="orderTag[o.status]" size="medium">{{ o.statusLabel }}</van-tag>
            </div>
            <div class="muted small">{{ o.supplier }}</div>
            <div class="line">
              <span class="muted small">{{ o.orderNo }} · {{ o.creator }} · {{ fmtRelative(o.time) }}</span>
              <b>{{ comma(o.total) }}</b>
            </div>
          </router-link>
        </van-list>
        <van-empty v-if="!orders.loading.value && !orders.items.value.length" :description="orders.error.value || '还没有采购单'" />
      </template>

      <div v-if="picked.size && tab === 'list'" class="bottom-bar">
        <button type="button" class="nav-link plain" @click="picked.clear()">取消</button>
        <van-button round plain type="primary" :disabled="!inStock" @click="goIssue">领用 {{ inStock }} 种</van-button>
        <van-button round type="primary" @click="goBuy">采购 {{ picked.size }} 种</van-button>
      </div>
    </template>
    <van-dialog v-model:show="renameOpen" title="改项目名称" show-cancel-button confirm-button-text="保存" :before-close="beforeRename">
      <van-field v-model="newName" type="textarea" rows="1" autosize maxlength="100" placeholder="项目名称" aria-label="项目名称" />
      <div class="hint">以前的单据也会跟着显示新名字，旧名字留在操作记录里。</div>
    </van-dialog>
    <van-action-sheet v-model:show="managerOpen" :actions="managerActions" title="选择项目经理" cancel-text="取消" close-on-click-action @select="setManager" />
  </div>
</template>

<style scoped>
.line {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}
.line .van-tag {
  flex: none;
}
.title {
  font-size: 20px;
  font-weight: 600;
  word-break: break-all;
}
.title {
  flex: 1;
}
.rename {
  flex: none;
  font-size: 15px;
}
.mgr {
  align-items: center;
  margin-top: 10px;
  font-size: 15px;
}
.total {
  margin: 6px 0 12px;
  font-size: 26px;
  font-weight: 600;
}
.total small {
  font-size: 14px;
  font-weight: 400;
}
.spend dl {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 8px 12px;
  margin: 0;
  font-size: 14px;
}
.spend dt {
  color: var(--xh-text-3);
}
.spend dd {
  margin: 0;
  text-align: right;
}
.about {
  align-items: center;
  padding: 12px 16px 0;
  font-size: 14px;
}
.box {
  flex: none;
  margin-right: 12px;
}
.item :deep(.van-cell__title) {
  word-break: break-all;
}
.item :deep(.van-cell__value) {
  display: none;
}
.name {
  font-size: 16px;
  font-weight: 500;
}
.spec {
  font-size: 13px;
}
.state {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  font-size: 15px;
}
.got {
  color: #b45309;
}
.small {
  font-size: 13px;
}
.used {
  margin-bottom: 6px;
  font-size: 16px;
}
.used b {
  flex: none;
}
.buy {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}
.lack {
  color: #b45309;
}
.row {
  display: block;
  color: inherit;
  text-decoration: none;
  font-size: 15px;
  line-height: 1.7;
  word-break: break-all;
}
</style>
