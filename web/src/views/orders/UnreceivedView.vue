<script setup lang="ts">
import { onMounted, ref } from 'vue';
import PageHeader from '../../components/PageHeader.vue';
import { api } from '../../api';
import { comma } from '../../money';
import { usePagedList } from '../../paged';
import type { Unreceived, UnreceivedRow } from '../../types';

const sum = ref<Unreceived | null>(null);
const refreshing = ref(false);
const list = usePagedList<UnreceivedRow>(() => '/orders/unreceived');
async function load() {
  // 列表自己会显示错误，合计取不到就先不显示
  sum.value = await api.get<Unreceived>('/orders/unreceived?limit=1').catch(() => null);
  await list.reload();
  refreshing.value = false;
}
onMounted(load);
</script>

<template>
  <div class="page">
    <PageHeader title="已付款未到货" back="/" />
    <van-pull-refresh v-model="refreshing" @refresh="load">
      <div v-if="sum" class="card">
        <div class="money">{{ comma(sum.amount) }} <small>元</small></div>
        <div class="muted">共 {{ sum.total }} 张单，按没到的数量 × 单价算，不含运费<template v-if="sum.overdue">；{{ sum.overdue }} 张过了预计到货日</template></div>
      </div>
      <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
        <router-link v-for="o in list.items.value" :key="o.id" :to="`/o/${o.orderNo}`" class="card row">
          <div class="line">
            <b>{{ o.summary }}</b>
            <b class="amt">{{ comma(o.amount) }}</b>
          </div>
          <div class="muted">{{ o.supplier }}<template v-if="o.partial"> · 已到一部分，剩下的</template></div>
          <div class="muted">{{ o.project }} · {{ o.creator }} · {{ o.orderNo }}</div>
          <div class="line dates">
            <span>{{ o.paidOn }} 付款</span>
            <span :class="{ late: o.overdueDays }">{{ o.overdueDays ? `过了 ${o.overdueDays} 天（预计 ${o.expectedOn}）` : `预计 ${o.expectedOn} 到货` }}</span>
          </div>
        </router-link>
      </van-list>
      <van-empty v-if="!list.loading.value && !list.items.value.length" :description="list.error.value || '付过款的货都到了'" />
    </van-pull-refresh>
  </div>
</template>

<style scoped>
.money {
  font-size: 28px;
  font-weight: 700;
}
.money small {
  font-size: 15px;
  font-weight: 400;
}
.row {
  display: block;
  color: inherit;
  line-height: 1.7;
}
.line {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}
.amt {
  flex: none;
}
.dates {
  margin-top: 4px;
  font-size: 14px;
}
.late {
  color: #d97706;
}
</style>
