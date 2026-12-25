<script setup lang="ts">
import { ref, watch } from 'vue';
import { api, errorMessage } from '../api';
import type { MaterialDetail } from '../types';
import PriceChart from './PriceChart.vue';

/** 一种物资以往每次采购的价格；materialId 为 0 时关闭 */
const materialId = defineModel<number>({ required: true });
const show = ref(false);
const data = ref<MaterialDetail | null>(null);
const error = ref('');
watch(materialId, async (id) => {
  show.value = !!id;
  if (!id) return;
  data.value = null;
  error.value = '';
  try {
    data.value = await api.get<MaterialDetail>(`/materials/${id}`);
  } catch (err) {
    error.value = errorMessage(err);
  }
});
watch(show, (v) => {
  if (!v) materialId.value = 0;
});
</script>

<template>
  <van-popup v-model:show="show" position="bottom" round closeable class="picker">
    <div class="sheet-title">历史采购价格（含税）</div>
    <div class="picker-list">
      <van-empty v-if="error" image="error" :description="error" />
      <div v-else-if="!data" class="center-loading"><van-loading /></div>
      <template v-else>
        <div class="hint">{{ data.material.name }} {{ data.material.spec }}</div>
        <van-empty v-if="!data.stats" image-size="80" description="暂无历史价格" />
        <template v-else>
          <div class="hint">最低 {{ data.stats.min }} · 平均 {{ data.stats.avg }} · 共 {{ data.stats.count }} 次（元/{{ data.material.priceUnit }}）</div>
          <div class="chart-box"><PriceChart :points="data.prices" :unit="data.material.priceUnit" /></div>
          <van-cell v-for="p in data.prices" :key="p.key" center :title="p.supplier">
            <template #label>
              {{ p.date }}<template v-if="p.quantity"> · {{ p.quantity }} {{ data.material.priceUnit }}</template>
              <div v-if="p.project">{{ p.project }}</div>
            </template>
            <template #value><b class="p">{{ p.unitPrice }}</b></template>
          </van-cell>
        </template>
      </template>
    </div>
  </van-popup>
</template>

<style scoped>
.chart-box {
  padding: 4px 16px 12px;
}
.p {
  font-size: 16px;
  color: var(--xh-text);
}
</style>
