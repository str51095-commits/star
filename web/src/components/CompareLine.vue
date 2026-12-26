<script setup lang="ts">
import { computed } from 'vue';
import { fmtDay } from '../format';
import { change } from '../money';
import type { Compare } from '../types';

/** 比上次涨跌多少、上次是谁家、最低和平均价。只提醒，不拦截。 */
const props = defineProps<{ price: string; compare: Compare | null | undefined }>();
defineEmits<{ history: [] }>();
const c = computed(() => (props.compare && Number(props.price) ? change(props.price, props.compare.last) : null));
const dir = computed(() => (!c.value ? '' : c.value.diff.startsWith('+') ? 'up' : c.value.diff.startsWith('-') ? 'down' : ''));
</script>

<template>
  <div class="compare">
    <template v-if="compare">
      <div v-if="c" class="change" :class="dir">
        <template v-if="dir">比上次{{ dir === 'up' ? '涨' : '降' }} {{ c.diff.slice(1) }} 元（{{ c.pct }}%）{{ dir === 'up' ? '↑' : '↓' }}</template>
        <template v-else>和上次一样</template>
      </div>
      <div class="muted">上次 {{ compare.last }}（{{ fmtDay(compare.lastDate) }} · {{ compare.lastSupplier }}）</div>
      <button type="button" class="more" @click="$emit('history')">
        <template v-if="compare.count">最低 {{ compare.min }} · 平均 {{ compare.avg }} · 历史 {{ compare.count }} 次 ›</template>
        <template v-else>看历史价格 ›</template>
      </button>
    </template>
    <div v-else class="muted">暂无历史价格</div>
  </div>
</template>

<style scoped>
.compare {
  font-size: 13px;
  line-height: 1.7;
}
.change {
  font-size: 14px;
  font-weight: 600;
}
.more {
  padding: 2px 0;
  border: 0;
  background: none;
  color: var(--xh-primary);
  font: inherit;
  text-align: left;
}
</style>
