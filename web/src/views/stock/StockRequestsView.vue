<script setup lang="ts">
import { ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PageHeader from '../../components/PageHeader.vue';
import { fmtRelative, requestTag } from '../../format';
import { debounce, usePagedList } from '../../paged';
import { hasRole } from '../../session';
import type { StockRequestRow } from '../../types';

/** 领用单和退库单：员工看自己的，仓管等角色能看全部 */
const route = useRoute();
const router = useRouter();
const canAll = hasRole('gm', 'buyer', 'finance', 'warehouse', 'pm');
const allName = hasRole('gm', 'buyer', 'finance', 'warehouse') ? '全部' : '我项目的';
const scope = ref(canAll && route.query.scope === 'all' ? 'all' : 'mine');
const status = ref(route.query.status === 'pending' ? 'pending' : '');
const q = ref(String(route.query.q ?? ''));
const list = usePagedList<StockRequestRow>(() => `/stock/requests?${new URLSearchParams({ scope: scope.value, status: status.value, q: q.value })}`);
void list.reload();
function apply() {
  void router.replace({ query: { ...(scope.value === 'all' && { scope: 'all' }), ...(status.value && { status: status.value }), ...(q.value && { q: q.value }) } });
  void list.reload();
}
watch([scope, status], apply);
watch(q, debounce(apply));
</script>

<template>
  <div class="page">
    <PageHeader title="领用和退库" back="/">
      <template #right><router-link to="/stock/new?type=issue" class="nav-link">领用物资</router-link></template>
    </PageHeader>
    <van-tabs v-if="canAll" v-model:active="scope">
      <van-tab title="我的" name="mine" />
      <van-tab :title="allName" name="all" />
    </van-tabs>
    <van-search v-model="q" placeholder="搜单号、物资、项目、领用人" shape="round" />
    <div class="chips">
      <button type="button" class="chip" :class="{ on: !status }" @click="status = ''">全部</button>
      <button type="button" class="chip" :class="{ on: status }" @click="status = 'pending'">待确认</button>
    </div>
    <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
      <router-link v-for="r in list.items.value" :key="r.id" :to="`/stock/requests/${r.id}`" class="card row">
        <div class="line">
          <b>{{ r.typeLabel }} · {{ r.project }}</b>
          <van-tag :type="requestTag[r.status]" size="medium">{{ r.statusLabel }}</van-tag>
        </div>
        <div v-for="(l, n) in r.lines.slice(0, 3)" :key="n">{{ l.name }}：{{ l.quantity }} {{ l.unit }}</div>
        <div v-if="r.lines.length > 3" class="muted">等 {{ r.lines.length }} 种</div>
        <div class="muted small">{{ r.creator }} · {{ fmtRelative(r.createdAt) }} · {{ r.docNo }}</div>
      </router-link>
    </van-list>
    <van-empty v-if="!list.loading.value && !list.items.value.length" :description="list.error.value || (q ? '没有找到' : status ? '没有等确认的单' : '还没有领用或退库')" />
  </div>
</template>

<style scoped>
.row {
  display: block;
  color: inherit;
  text-decoration: none;
  font-size: 15px;
  line-height: 1.7;
  word-break: break-all;
}
.line {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}
.line b {
  font-size: 16px;
}
.line .van-tag {
  flex: none;
}
.small {
  font-size: 13px;
}
</style>
