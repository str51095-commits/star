<script setup lang="ts">
import { ref, watch } from 'vue';
import PageHeader from '../../components/PageHeader.vue';
import { debounce, usePagedList } from '../../paged';
import { hasRole } from '../../session';
import type { ReceivingRow } from '../../types';

/** 等到货的单：员工看自己买的，仓管看全部 */
const all = hasRole('warehouse');
const q = ref('');
const refreshing = ref(false);
const list = usePagedList<ReceivingRow>(() => `/orders/receiving?${new URLSearchParams({ q: q.value })}`);
async function load() {
  await list.reload();
  refreshing.value = false;
}
void load();
watch(q, debounce(load));
</script>

<template>
  <div class="page">
    <PageHeader title="到货验收" back="/" />
    <van-search v-model="q" placeholder="搜单号、物资、项目、供应商、提交人" shape="round" />
    <van-pull-refresh v-model="refreshing" @refresh="load">
      <div class="hint">{{ all ? '付过款、货还没到齐的单。谁买的谁验收，提交人不在现场时仓管可以代为验收。' : '你买的、付过款、货还没到齐的单。货到了点进去验收。' }}</div>
      <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
        <div v-for="o in list.items.value" :key="o.id" class="card">
          <router-link :to="`/o/${o.orderNo}`" class="info">
            <b class="sum">{{ o.summary }}</b>
            <div class="muted">{{ o.supplier }}</div>
            <div class="muted">{{ o.project }} · {{ o.orderNo }}</div>
            <div v-if="all" class="muted">提交人：{{ o.mine ? '我' : o.creator }}</div>
            <div>{{ o.deliveryType === 'site' ? `送到项目现场${o.address ? `：${o.address}` : ''}` : '送到仓库' }}</div>
            <div :class="{ late: o.overdueDays }">{{ o.overdueDays ? `到货超期 ${o.overdueDays} 天（预计 ${o.expectedOn}）` : `预计 ${o.expectedOn} 到货` }}<template v-if="o.partial"> · 已到一部分</template></div>
          </router-link>
          <van-button block round type="primary" :to="`/orders/${o.id}/receive`">货到了，验收</van-button>
        </div>
      </van-list>
      <van-empty v-if="!list.loading.value && !list.items.value.length" :description="list.error.value || (q ? '没有找到' : '没有等到货的单')" />
    </van-pull-refresh>
  </div>
</template>

<style scoped>
.info {
  display: block;
  margin-bottom: 14px;
  color: inherit;
  font-size: 15px;
  line-height: 1.7;
}
.sum {
  font-size: 17px;
}
.late {
  color: #d97706;
  font-weight: 600;
}
</style>
