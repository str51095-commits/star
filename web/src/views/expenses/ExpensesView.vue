<script setup lang="ts">
import { ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PageHeader from '../../components/PageHeader.vue';
import { expenseTag, fmtRelative } from '../../format';
import { comma } from '../../money';
import { debounce, usePagedList } from '../../paged';
import { hasRole } from '../../session';
import type { ExpenseRow } from '../../types';

/** 预支、垫付、应酬：员工只看到自己的，总经理、管理员和财务能看全部 */
const route = useRoute();
const router = useRouter();
const canAll = hasRole('gm', 'finance');
const FILTERS = { '': '全部', pending: '待审批', to_pay: '待付款', to_settle: '待报销' };
const scope = ref(canAll && route.query.scope === 'all' ? 'all' : 'mine');
const status = ref(String(route.query.status ?? '') in FILTERS ? String(route.query.status ?? '') : '');
const q = ref(String(route.query.q ?? ''));
const list = usePagedList<ExpenseRow>(() => `/expenses?${new URLSearchParams({ scope: scope.value, status: status.value, q: q.value })}`);
void list.reload();
function apply() {
  void router.replace({ query: { ...(scope.value === 'all' && { scope: 'all' }), ...(status.value && { status: status.value }), ...(q.value && { q: q.value }) } });
  void list.reload();
}
watch([scope, status], apply);
watch(q, debounce(apply));
</script>

<template>
  <div class="page with-bar">
    <PageHeader title="费用申请" back="/" />
    <van-tabs v-if="canAll" v-model:active="scope">
      <van-tab title="我的" name="mine" />
      <van-tab title="全部" name="all" />
    </van-tabs>
    <van-search v-model="q" :placeholder="scope === 'all' ? '搜单号、事由、申请人、项目' : '搜单号、事由、项目'" shape="round" />
    <div class="chips">
      <button v-for="(label, k) in FILTERS" :key="k" type="button" class="chip" :class="{ on: status === k }" @click="status = k">{{ label }}</button>
    </div>
    <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
      <router-link v-for="e in list.items.value" :key="e.id" :to="`/expenses/${e.id}`" class="card row">
        <div class="line">
          <b>{{ e.typeLabel }} {{ comma(e.amount) }} 元</b>
          <van-tag :type="expenseTag[e.status]" size="medium">{{ e.statusLabel }}</van-tag>
        </div>
        <div class="reason">{{ e.reason }}</div>
        <div class="muted small">{{ [e.creator, e.project, fmtRelative(e.submittedAt), e.docNo].filter(Boolean).join(' · ') }}</div>
      </router-link>
    </van-list>
    <van-empty v-if="!list.loading.value && !list.items.value.length" :description="list.error.value || (q || status ? '没有找到' : '还没有费用申请')" />
    <div class="bottom-bar"><van-button round type="primary" to="/expenses/new">新的申请</van-button></div>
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
  font-size: 17px;
}
.line .van-tag {
  flex: none;
}
.reason {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.small {
  font-size: 13px;
}
</style>
