<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, errorMessage } from '../../api';
import { fmtTime, takeTag } from '../../format';
import { usePagedList } from '../../paged';
import { hasRole } from '../../session';
import type { StocktakeRow } from '../../types';

const router = useRouter();
const keeper = hasRole('warehouse');
const list = usePagedList<StocktakeRow>(() => '/stock/takes');
void list.reload();
const busy = ref(false);
async function start() {
  if (busy.value) return;
  busy.value = true;
  try {
    const r = await api.post<{ id: number; existed: boolean }>('/stock/takes');
    if (r.existed) showToast('有一张还没做完，带你去那一张');
    await router.push(`/stocktakes/${r.id}`);
  } catch (err) {
    showToast(errorMessage(err));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="page" :class="{ 'with-bar': keeper }">
    <PageHeader title="盘点" back="/" />
    <div class="hint">把仓库里的货数一遍，和账上对不上的，由另一个人复核后调整库存。</div>
    <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
      <router-link v-for="t in list.items.value" :key="t.id" :to="`/stocktakes/${t.id}`" class="card row">
        <div class="line">
          <b>{{ t.docNo }}</b>
          <van-tag :type="takeTag[t.status]" size="medium">{{ t.statusLabel }}</van-tag>
        </div>
        <div>盘了 {{ t.counted }} 种{{ t.counted ? (t.different ? `，${t.different} 种对不上` : '，全都对得上') : '' }}</div>
        <div class="muted small">{{ t.creator }} · {{ fmtTime(t.createdAt) }}</div>
      </router-link>
    </van-list>
    <van-empty v-if="!list.loading.value && !list.items.value.length" :description="list.error.value || '还没有盘点过'" />
    <div v-if="keeper" class="bottom-bar"><van-button round type="primary" :loading="busy" @click="start">开始盘点</van-button></div>
  </div>
</template>

<style scoped>
.row {
  display: block;
  color: inherit;
  text-decoration: none;
  font-size: 15px;
  line-height: 1.7;
}
.line {
  display: flex;
  justify-content: space-between;
}
.small {
  font-size: 13px;
}
</style>
