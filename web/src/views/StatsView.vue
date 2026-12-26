<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PageHeader from '../components/PageHeader.vue';
import { api, errorMessage } from '../api';
import { comma } from '../money';
import type { Stats, StatsRow } from '../types';

/** 按月份、项目、供应商统计；电脑上显示成表格，可以导出 Excel */
const route = useRoute();
const router = useRouter();

// ---- 时间 ----
const now = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7);
const year = Number(now.slice(0, 4));
const last = now.endsWith('-01') ? `${year - 1}-12` : `${year}-${String(Number(now.slice(5)) - 1).padStart(2, '0')}`;
const RANGES = [
  { key: 'year', label: '今年', from: `${year}-01`, to: `${year}-12` },
  { key: 'month', label: '本月', from: now, to: now },
  { key: 'last', label: '上月', from: last, to: last },
  { key: 'lastyear', label: '去年', from: `${year - 1}-01`, to: `${year - 1}-12` },
  { key: 'all', label: '全部', from: '', to: '' },
];
const isMonth = (v: unknown): v is string => typeof v === 'string' && /^20\d{2}-\d{2}$/.test(v);
const range = ref([...RANGES.map((r) => r.key), 'custom'].includes(String(route.query.range)) ? String(route.query.range) : 'year');
const from = ref(isMonth(route.query.from) ? route.query.from : `${year}-01`);
const to = ref(isMonth(route.query.to) ? route.query.to : now);
const chosen = computed(() => RANGES.find((r) => r.key === range.value) ?? { from: from.value, to: to.value });
const qs = computed(() => new URLSearchParams({ ...(chosen.value.from && { from: chosen.value.from }), ...(chosen.value.to && { to: chosen.value.to }) }).toString());

const picking = ref<'' | 'from' | 'to'>('');
const picked = ref<string[]>([]);
function openPicker(which: 'from' | 'to') {
  picked.value = (which === 'from' ? from.value : to.value).split('-');
  picking.value = which;
}
function confirmMonth() {
  const v = picked.value.join('-');
  if (picking.value === 'from') from.value = v;
  else to.value = v;
  // 选反了就把另一头也挪过来，不报错
  if (from.value > to.value) from.value = to.value = v;
  picking.value = '';
}

// ---- 数据 ----
type By = 'month' | 'project' | 'supplier';
const TABS: Array<{ name: By; title: string; head: string }> = [
  { name: 'month', title: '按月份', head: '月份' },
  { name: 'project', title: '按项目', head: '项目' },
  { name: 'supplier', title: '按供应商', head: '供应商' },
];
const by = ref<By>(TABS.some((t) => t.name === route.query.by) ? (route.query.by as By) : 'month');
const data = ref<Stats | null>(null);
const error = ref('');
const loading = ref(false);
let seq = 0;
async function load() {
  const mine = ++seq;
  loading.value = true;
  error.value = '';
  try {
    const r = await api.get<Stats>(`/stats?${qs.value}`);
    if (mine === seq) data.value = r;
  } catch (err) {
    if (mine === seq) {
      data.value = null;
      error.value = errorMessage(err);
    }
  } finally {
    if (mine === seq) loading.value = false;
  }
}
void load();
watch(qs, load);
watch([range, by, from, to], () => {
  void router.replace({ query: { range: range.value, by: by.value, ...(range.value === 'custom' && { from: from.value, to: to.value }) } });
});

const rows = computed<StatsRow[]>(() => data.value?.[by.value] ?? []);
const max = computed(() => Math.max(1, ...rows.value.map((r) => Number(r.approved))));
const width = (r: StatsRow) => `${(Number(r.approved) / max.value) * 100}%`;
/** 费用不分供应商 */
const COLS = computed(() => (['paid', 'unreceived', 'refund', ...(by.value === 'supplier' ? [] : ['expenses'])] as Array<'paid' | 'unreceived' | 'refund' | 'expenses'>));
const zero = (v: string) => v === '0.00';
/** 手机上的第二行，是 0 的不写 */
const parts = (r: StatsRow) => [r.orders && `${r.orders} 单`, r.orders && `已付款 ${comma(r.paid)}`, !zero(r.unreceived) && `未到货 ${comma(r.unreceived)}`, !zero(r.refund) && `退款 ${comma(r.refund)}`, by.value !== 'supplier' && !zero(r.expenses) && `费用 ${comma(r.expenses)}`].filter(Boolean) as string[];

// ---- 屏幕宽的显示成表格 ----
const mq = window.matchMedia('(min-width: 640px)');
const wide = ref(mq.matches);
const onWide = () => (wide.value = mq.matches);
onMounted(() => mq.addEventListener('change', onWide));
onBeforeUnmount(() => mq.removeEventListener('change', onWide));
</script>

<template>
  <div class="page">
    <PageHeader title="统计报表" back="/">
      <template v-if="wide && data?.month.length" #right><a :href="`/api/stats/export?${qs}`" download class="nav-link">导出 Excel</a></template>
    </PageHeader>
    <div class="chips">
      <button v-for="r in RANGES" :key="r.key" type="button" class="chip" :class="{ on: range === r.key }" @click="range = r.key">{{ r.label }}</button>
      <button type="button" class="chip" :class="{ on: range === 'custom' }" @click="range = 'custom'">自选月份</button>
    </div>
    <van-cell-group v-if="range === 'custom'" inset class="custom">
      <van-cell title="从" :value="from" is-link @click="openPicker('from')" />
      <van-cell title="到" :value="to" is-link @click="openPicker('to')" />
    </van-cell-group>

    <van-empty v-if="error" image="network" :description="error" />
    <div v-else-if="!data" class="center-loading"><van-loading /></div>
    <div v-else :class="{ stale: loading }">
      <div class="card">
        <div class="muted">批准金额（{{ data.total.orders }} 张单）</div>
        <div class="money">{{ comma(data.total.approved) }} <small>元</small></div>
        <dl>
          <div>
            <dt>已付款</dt>
            <dd>{{ comma(data.total.paid) }}</dd>
          </div>
          <div>
            <dt>已付款未到货</dt>
            <dd>{{ comma(data.total.unreceived) }}</dd>
          </div>
          <div>
            <dt>退款</dt>
            <dd>{{ comma(data.total.refund) }}</dd>
          </div>
          <div>
            <dt>费用（另算）</dt>
            <dd>{{ comma(data.total.expenses) }}</dd>
          </div>
        </dl>
      </div>

      <van-tabs v-model:active="by">
        <van-tab v-for="t in TABS" :key="t.name" :title="t.title" :name="t.name" />
      </van-tabs>
      <van-empty v-if="!rows.length" description="这段时间没有批准的采购单，也没有付过费用" />
      <div v-else-if="wide" class="card table">
        <table>
          <thead>
            <tr>
              <th>{{ TABS.find((t) => t.name === by)!.head }}</th>
              <th>单数</th>
              <th>批准金额</th>
              <th>已付款</th>
              <th>已付款未到货</th>
              <th>退款</th>
              <th v-if="by !== 'supplier'">费用</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.key">
              <td>
                <router-link v-if="by === 'supplier'" :to="`/suppliers/${r.key}`" class="link">{{ r.name }}</router-link>
                <template v-else>{{ r.name }}</template>
                <div class="bar"><i :style="{ width: width(r) }"></i></div>
              </td>
              <td>{{ r.orders }}</td>
              <td>
                <b>{{ comma(r.approved) }}</b>
              </td>
              <td v-for="k in COLS" :key="k" :class="{ zero: zero(r[k]) }">{{ comma(r[k]) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="card list">
        <component :is="by === 'supplier' ? 'router-link' : 'div'" v-for="r in rows" :key="r.key" :to="by === 'supplier' ? `/suppliers/${r.key}` : undefined" class="item">
          <div class="line">
            <span>{{ r.name }}</span>
            <b>{{ comma(r.approved) }}</b>
          </div>
          <div class="bar"><i :style="{ width: width(r) }"></i></div>
          <div class="sub"><span v-for="t in parts(r)" :key="t">{{ t }}</span></div>
        </component>
      </div>

      <div class="hint">
        按审批通过的日期算在哪个月；付款、未到货和退款是这些单到现在为止的情况。批准金额含运费，已减优惠。作废的单和 Excel 导入的历史价格不算。<br />费用是预支、垫付、应酬实际付出去的钱，按付款日期算，退回来的已经减掉；没有算在"已付款"里，也不分供应商。
        <template v-if="!wide"><br />要导出 Excel，请在电脑上打开这个页面。</template>
      </div>
    </div>

    <van-popup :show="!!picking" position="bottom" round @update:show="picking = ''">
      <van-date-picker v-if="picking" v-model="picked" :title="picking === 'from' ? '从哪个月' : '到哪个月'" :columns-type="['year', 'month']" :min-date="new Date(2025, 0, 1)" :max-date="new Date(year, 11, 31)" @confirm="confirmMonth" @cancel="picking = ''" />
    </van-popup>
  </div>
</template>

<style scoped>
.custom {
  margin-top: 12px;
}
.stale {
  opacity: 0.5;
}
.money {
  font-size: 28px;
  font-weight: 700;
  word-break: break-all;
}
.money small {
  font-size: 15px;
  font-weight: 400;
}
dl {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 28px;
  margin: 12px 0 0;
}
dt {
  font-size: 13px;
  color: var(--xh-text-3);
}
dd {
  margin: 2px 0 0;
  font-size: 16px;
  font-weight: 500;
}
.list {
  padding: 4px 16px;
}
.item {
  display: block;
  padding: 12px 0;
  color: inherit;
  text-decoration: none;
}
.item + .item {
  border-top: 1px solid #eef0f3;
}
.line {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 16px;
}
.line span {
  word-break: break-all;
}
.line b {
  flex: none;
}
.bar {
  height: 6px;
  margin: 7px 0 6px;
  border-radius: 3px;
  background: #eef2f7;
}
.bar i {
  display: block;
  min-width: 2px;
  height: 100%;
  border-radius: 0 3px 3px 0;
  background: var(--xh-primary);
}
.sub {
  font-size: 13px;
  line-height: 1.6;
  color: var(--xh-text-3);
}
.sub {
  display: flex;
  flex-wrap: wrap;
  gap: 0 14px;
}
.table {
  overflow-x: auto;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
th {
  padding: 0 0 8px 12px;
  font-weight: 400;
  color: var(--xh-text-3);
  text-align: right;
  white-space: nowrap;
}
td {
  padding: 9px 0 6px 12px;
  border-top: 1px solid #eef0f3;
  text-align: right;
  vertical-align: top;
  white-space: nowrap;
}
th:first-child,
td:first-child {
  width: 34%;
  padding-left: 0;
  text-align: left;
  white-space: normal;
}
.zero {
  color: #9ca3af;
}
.link {
  color: var(--xh-primary);
  text-decoration: none;
}
</style>
