<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PageHeader from '../../components/PageHeader.vue';
import { fmtRelative } from '../../format';
import { debounce, usePagedList } from '../../paged';
import type { LedgerRow } from '../../types';

/** 库存每次增减的记录，能点回原来的单据 */
const route = useRoute();
const router = useRouter();
const materialId = computed(() => Number(route.query.materialId) || 0);
const q = ref(String(route.query.q ?? ''));
const list = usePagedList<LedgerRow>(() => `/stock/ledger?${new URLSearchParams({ q: q.value, ...(materialId.value ? { materialId: String(materialId.value) } : {}) })}`);
void list.reload();
watch(
  q,
  debounce(() => {
    void router.replace({ query: { ...route.query, q: q.value || undefined } });
    void list.reload();
  }),
);
</script>

<template>
  <div class="page">
    <PageHeader title="库存流水" />
    <van-search v-model="q" :placeholder="materialId ? '搜单号、项目、领用人' : '搜物资、单号、项目、领用人'" shape="round" />
    <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
      <div v-for="l in list.items.value" :key="l.id" class="card row">
        <div class="line">
          <router-link :to="`/materials/${l.materialId}`" class="mat"><b>{{ l.name }}</b> <span class="muted">{{ l.spec }}</span></router-link>
          <b class="change" :class="{ out: l.change.startsWith('-') }">{{ l.change }} <small>{{ l.unit }}</small></b>
        </div>
        <div class="line">
          <span>{{ l.typeLabel }}<template v-if="l.project"> · {{ l.project }}</template></span>
          <span class="muted left">剩 {{ l.balance }}</span>
        </div>
        <div class="line small muted">
          <span>{{ l.requester ?? l.operator }} · {{ fmtRelative(l.createdAt) }}</span>
          <router-link v-if="l.source" :to="l.source.link" class="nav-link src">{{ l.source.text }} ›</router-link>
        </div>
      </div>
    </van-list>
    <van-empty v-if="!list.loading.value && !list.items.value.length" :description="list.error.value || (q ? '没有找到' : '还没有出入库记录')" />
  </div>
</template>

<style scoped>
.row {
  padding: 12px 16px;
  font-size: 15px;
  line-height: 1.7;
}
.line {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}
.mat {
  color: inherit;
  text-decoration: none;
  word-break: break-all;
}
.change,
.left {
  flex: none;
  color: #15803d;
}
.change.out {
  color: var(--xh-text);
}
.change small {
  font-weight: 400;
}
.left {
  color: var(--xh-text-3);
}
.small {
  font-size: 13px;
}
.src {
  flex: none;
  font-size: 13px;
}
</style>
