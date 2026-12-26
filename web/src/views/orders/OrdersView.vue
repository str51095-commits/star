<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, errorMessage } from '../../api';
import { newKey } from '../../drafts';
import { fmtRelative, orderTag } from '../../format';
import { comma } from '../../money';
import { debounce, usePagedList } from '../../paged';
import { hasRole } from '../../session';
import type { OrderRow } from '../../types';

const route = useRoute();
const router = useRouter();
const canAll = hasRole('gm', 'buyer', 'finance', 'admin', 'warehouse', 'pm');
// 项目经理的"全部"只有自己项目的
const allName = hasRole('gm', 'buyer', 'finance', 'warehouse') ? '全部单据' : '我项目的单据';
const FILTERS = [
  { label: '全部', value: '' },
  { label: '没提交的', value: 'draft,to_fill,rejected,revising' },
  { label: '待审批', value: 'pending' },
  { label: '待付款', value: 'to_pay' },
  { label: '待到货', value: 'to_receive,partial' },
  { label: '待补发票', value: 'to_invoice' },
  { label: '已完成', value: 'done' },
  { label: '已作废', value: 'voided' },
];
// 条件放在网址里，看完单据返回时还在
const scope = ref(canAll && route.query.scope === 'all' ? 'all' : 'mine');
const status = ref(String(route.query.status ?? ''));
const q = ref(String(route.query.q ?? ''));
const list = usePagedList<OrderRow>(() => `/orders?${new URLSearchParams({ scope: scope.value, status: status.value, q: q.value })}`);
void list.reload();
function apply() {
  void router.replace({ query: { ...(scope.value === 'all' ? { scope: 'all' } : {}), ...(status.value ? { status: status.value } : {}), ...(q.value ? { q: q.value } : {}) } });
  void list.reload();
}
watch([scope, status], apply);
watch(q, debounce(apply));
const title = computed(() => (scope.value === 'all' ? allName : '我的单据'));

function open(o: OrderRow) {
  void router.push(o.orderNo ? `/o/${o.orderNo}` : `/orders/${o.id}/edit`);
}
const copying = ref(0);
async function copy(o: OrderRow) {
  if (copying.value) return;
  copying.value = o.id;
  try {
    const r = await api.post<{ id: number }>(`/orders/${o.id}/copy`, { clientKey: newKey() });
    await router.push(`/orders/${r.id}/edit`);
  } catch (err) {
    showToast(errorMessage(err));
  } finally {
    copying.value = 0;
  }
}
</script>

<template>
  <div class="page">
    <PageHeader :title="title" back="/">
      <template #right><router-link to="/order/new" class="nav-link">我要采购</router-link></template>
    </PageHeader>
    <van-tabs v-if="canAll" v-model:active="scope">
      <van-tab title="我的单据" name="mine" />
      <van-tab :title="allName" name="all" />
    </van-tabs>
    <van-search v-model="q" placeholder="搜单号、物资、项目、供应商、提交人" shape="round" />
    <div class="chips">
      <button v-for="f in FILTERS" :key="f.value" type="button" class="chip" :class="{ on: status === f.value }" @click="status = f.value">{{ f.label }}</button>
    </div>
    <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" class="list" @load="list.more()">
      <div v-for="o in list.items.value" :key="o.id" class="card order" @click="open(o)">
        <div class="line">
          <b class="sum"><span v-if="o.urgent" class="danger-text">加急｜</span>{{ o.summary || '还没选物资' }}</b>
          <van-tag :type="orderTag[o.status]" size="medium">{{ o.statusLabel }}</van-tag>
        </div>
        <div v-if="o.overdueDays || o.exception" class="tags marks">
          <van-tag v-if="o.overdueDays" type="danger" plain size="medium">到货超期 {{ o.overdueDays }} 天</van-tag>
          <van-tag v-if="o.exception" type="warning" plain size="medium">有异常</van-tag>
        </div>
        <div class="muted small">{{ o.project ?? '没选项目' }} · {{ o.supplier ?? '没选供应商' }}</div>
        <div class="line foot">
          <span class="muted small">{{ o.orderNo ?? '草稿' }} · {{ scope === 'all' ? `${o.creator} · ` : '' }}{{ fmtRelative(o.time) }}</span>
          <b class="money">{{ comma(o.total) }}</b>
        </div>
        <div v-if="o.orderNo" class="ops">
          <van-button size="small" round plain type="primary" icon="replay" :loading="copying === o.id" @click.stop="copy(o)">再来一单</van-button>
        </div>
      </div>
    </van-list>
    <van-empty v-if="!list.loading.value && !list.items.value.length" :description="list.error.value || '没有单据'" />
  </div>
</template>

<style scoped>
.order {
  cursor: pointer;
}
.line {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}
.line .van-tag {
  flex: none;
}
.sum {
  font-size: 16px;
  word-break: break-all;
}
.marks {
  margin-top: 6px;
}
.small {
  margin-top: 6px;
  font-size: 13px;
}
.foot {
  align-items: baseline;
}
.money {
  font-size: 17px;
}
.ops {
  display: flex;
  justify-content: flex-end;
  margin-top: 10px;
}
</style>
