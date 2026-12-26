<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PageHeader from '../../components/PageHeader.vue';
import { api } from '../../api';
import { debounce, usePagedList } from '../../paged';
import { hasRole } from '../../session';
import type { StockRow } from '../../types';

/** 仓库里有什么，每种还有多少 */
const route = useRoute();
const router = useRouter();
const q = ref(String(route.query.q ?? ''));
const filter = ref(['low', 'all'].includes(String(route.query.filter)) ? String(route.query.filter) : 'have');
const lowCount = ref(0);
// 搜索时连没货的也列出来，免得以为物资库里没有
const list = usePagedList<StockRow>(() => `/stock?${new URLSearchParams({ q: q.value, filter: q.value.trim() && filter.value === 'have' ? 'all' : filter.value })}`);
async function load() {
  await list.reload();
  refreshing.value = false;
}
const refreshing = ref(false);
void load();
api.get<{ lowCount: number }>('/stock?limit=1').then(
  (r) => (lowCount.value = r.lowCount),
  () => undefined,
);
function apply() {
  void router.replace({ query: { ...(filter.value !== 'have' && { filter: filter.value }), ...(q.value && { q: q.value }) } });
  void list.reload();
}
watch(filter, apply);
watch(q, debounce(apply));
const FILTERS = computed(() => [
  { value: 'have', label: '有货的' },
  { value: 'low', label: `库存不多${lowCount.value ? `（${lowCount.value}）` : ''}` },
  { value: 'all', label: '全部物资' },
]);
const viewer = hasRole('gm', 'buyer', 'finance', 'warehouse');
</script>

<template>
  <div class="page with-bar">
    <PageHeader title="库存" back="/">
      <template v-if="viewer" #right><router-link to="/stock/ledger" class="nav-link">流水</router-link></template>
    </PageHeader>
    <van-search v-model="q" placeholder="搜名称、规格、别名或拼音首字母" shape="round" />
    <div class="chips">
      <button v-for="f in FILTERS" :key="f.value" type="button" class="chip" :class="{ on: filter === f.value }" @click="filter = f.value">{{ f.label }}</button>
    </div>
    <van-pull-refresh v-model="refreshing" class="body" @refresh="load">
      <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
        <van-cell-group v-if="list.items.value.length" inset>
          <van-cell v-for="m in list.items.value" :key="m.id" is-link center :to="`/materials/${m.id}`">
            <template #title>
              <div class="name">{{ m.name }}</div>
              <div class="muted">{{ m.spec || '没填规格' }}</div>
            </template>
            <template #value>
              <div class="qty" :class="{ low: m.low, none: m.quantity === '0' }">{{ m.quantity }} <small>{{ m.unit }}</small></div>
              <div v-if="m.low" class="lowline">低库存线 {{ m.lowStock }}</div>
            </template>
          </van-cell>
        </van-cell-group>
      </van-list>
      <van-empty v-if="!list.loading.value && !list.items.value.length" :description="list.error.value || (q ? '没有找到' : filter === 'low' ? '没有库存不多的物资' : '仓库里还没有货')" />
      <div v-if="filter === 'low' && !q" class="hint">到了或低于"低库存线"的会列在这里。低库存线由采购员、仓管或管理员在物资的"编辑"里设，不设就不提醒。</div>
    </van-pull-refresh>
    <div class="bottom-bar">
      <van-button round plain type="primary" to="/stock/new?type=return">退回仓库</van-button>
      <van-button round type="primary" to="/stock/new?type=issue">领用物资</van-button>
    </div>
  </div>
</template>

<style scoped>
.body {
  min-height: 50vh;
  padding-top: 12px;
}
.name {
  font-size: 16px;
  font-weight: 500;
}
:deep(.van-cell__title) {
  flex: 1.6;
  word-break: break-all;
}
.qty {
  font-size: 19px;
  font-weight: 600;
  color: var(--xh-text);
  word-break: break-all;
}
.qty small {
  font-size: 13px;
  font-weight: 400;
}
.qty.none {
  color: #9ca3af;
}
.qty.low {
  color: var(--xh-danger);
}
.lowline {
  font-size: 12px;
  color: var(--xh-danger);
}
</style>
