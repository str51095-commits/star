<script setup lang="ts">
// 价格走势图：一条线，按日期从左到右；手指按住或鼠标移上去看每一次的明细
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { PricePoint } from '../types';

const props = defineProps<{ points: PricePoint[]; unit: string }>();

const H = 200;
const PAD = { top: 26, right: 16, bottom: 26 };
const box = ref<HTMLElement>();
const width = ref(340);
let ro: ResizeObserver | undefined;
onMounted(() => {
  ro = new ResizeObserver(([e]) => (width.value = Math.max(240, Math.round(e!.contentRect.width))));
  ro.observe(box.value!);
});
onBeforeUnmount(() => ro?.disconnect());

/** 从早到晚 */
const data = computed(() =>
  [...props.points].reverse().map((p) => ({ p, t: Date.parse(p.date + 'T00:00:00Z'), v: Number(p.unitPrice) })),
);

/** 纵轴取整齐的刻度 */
const scale = computed(() => {
  const vs = data.value.map((d) => d.v);
  let lo = Math.min(...vs);
  let hi = Math.max(...vs);
  if (lo === hi) {
    lo *= 0.9;
    hi *= 1.1;
  }
  const raw = (hi - lo) / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const min = Math.max(0, Math.floor(lo / step + 1e-9) * step);
  const max = Math.ceil(hi / step - 1e-9) * step;
  const digits = Math.min(6, Math.max(0, -Math.floor(Math.log10(step) + 1e-9) + (step / mag === 2.5 ? 1 : 0)));
  const ticks: Array<{ v: number; label: string }> = [];
  for (let v = min; v <= max + step / 2; v += step) ticks.push({ v, label: v.toFixed(digits) });
  return { min, max, ticks };
});

const left = computed(() => Math.max(...scale.value.ticks.map((t) => t.label.length)) * 7 + 12);
const x = (t: number) => {
  const first = data.value[0]!.t;
  const span = data.value[data.value.length - 1]!.t - first;
  // 两头各留一点，第一个点不压着刻度数字
  const w = width.value - left.value - PAD.right - 12;
  return left.value + 6 + (span === 0 ? 0.5 : (t - first) / span) * w;
};
const y = (v: number) => PAD.top + (1 - (v - scale.value.min) / (scale.value.max - scale.value.min)) * (H - PAD.top - PAD.bottom);

const dots = computed(() => data.value.map((d) => ({ ...d, x: x(d.t), y: y(d.v) })));
const path = computed(() => dots.value.map((d, i) => `${i ? 'L' : 'M'}${d.x.toFixed(1)},${d.y.toFixed(1)}`).join(''));
/** 点太多时只画线，不画每个点 */
const showDots = computed(() => dots.value.length <= 30);
const last = computed(() => dots.value[dots.value.length - 1]!);
const lastAnchor = computed(() => (last.value.x > width.value - 50 ? 'end' : 'middle'));

const active = ref<number | null>(null);
watch(
  () => props.points,
  () => (active.value = null),
);
function pick(e: PointerEvent) {
  const rect = box.value!.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;
  let best = 0;
  let dist = Infinity;
  dots.value.forEach((d, i) => {
    // 先看左右位置；同一天有几次时再看上下
    const dd = Math.abs(d.x - px) * 1000 + Math.abs(d.y - py);
    if (dd < dist) {
      dist = dd;
      best = i;
    }
  });
  active.value = best;
}
function key(e: KeyboardEvent) {
  const n = dots.value.length;
  const cur = active.value ?? n - 1;
  if (e.key === 'ArrowLeft') active.value = Math.max(0, cur - 1);
  else if (e.key === 'ArrowRight') active.value = Math.min(n - 1, active.value === null ? n - 1 : cur + 1);
  else return;
  e.preventDefault();
}
const tip = computed(() => {
  if (active.value === null) return null;
  const d = dots.value[active.value];
  if (!d) return null;
  const w = 190;
  return { d, style: { width: `${w}px`, left: `${Math.min(Math.max(d.x - w / 2, 0), width.value - w)}px` } };
});
</script>

<template>
  <div
    ref="box"
    class="chart"
    tabindex="0"
    role="img"
    :aria-label="`价格走势，共 ${points.length} 次，最近一次 ${last.p.unitPrice} 元/${unit}。每次的明细见下面的列表`"
    @pointermove="pick"
    @pointerdown="pick"
    @pointerleave="active = null"
    @keydown="key"
    @blur="active = null"
  >
    <svg :width="width" :height="H" :viewBox="`0 0 ${width} ${H}`" aria-hidden="true">
      <text x="0" y="11" class="axis">元/{{ unit }}</text>
      <g v-for="t in scale.ticks" :key="t.label">
        <line :x1="left" :x2="width - PAD.right" :y1="y(t.v)" :y2="y(t.v)" class="grid" />
        <text :x="left - 6" :y="y(t.v) + 4" text-anchor="end" class="axis">{{ t.label }}</text>
      </g>
      <text :x="dots.length > 1 ? left : last.x" :y="H - 6" :text-anchor="dots.length > 1 ? 'start' : 'middle'" class="axis">
        {{ dots[0]!.p.date }}
      </text>
      <text v-if="dots.length > 1 && dots[0]!.t !== last.t" :x="width - PAD.right" :y="H - 6" text-anchor="end" class="axis">{{ last.p.date }}</text>
      <line v-if="tip" :x1="tip.d.x" :x2="tip.d.x" :y1="PAD.top" :y2="H - PAD.bottom" class="cross" />
      <path :d="path" class="line" />
      <template v-if="showDots">
        <circle v-for="d in dots" :key="d.p.key" :cx="d.x" :cy="d.y" r="4" class="dot" />
      </template>
      <circle v-else :cx="last.x" :cy="last.y" r="4" class="dot" />
      <circle v-if="tip" :cx="tip.d.x" :cy="tip.d.y" r="6" class="dot" />
      <text v-if="!tip" :x="last.x" :y="last.y - 10" :text-anchor="lastAnchor" class="value">{{ last.p.unitPrice }}</text>
    </svg>
    <div v-if="tip" class="tip" :style="tip.style">
      <div class="tip-price">{{ tip.d.p.unitPrice }} 元/{{ unit }}</div>
      <div>{{ tip.d.p.date }}</div>
      <div>{{ tip.d.p.supplier }}</div>
      <div v-if="tip.d.p.quantity">数量 {{ tip.d.p.quantity }} {{ unit }}</div>
    </div>
  </div>
</template>

<style scoped>
.chart {
  position: relative;
  touch-action: pan-y;
  outline: none;
  user-select: none;
  -webkit-user-select: none;
}
.chart:focus-visible {
  box-shadow: 0 0 0 2px var(--xh-primary);
  border-radius: 6px;
}
svg {
  display: block;
}
.axis {
  font-size: 11px;
  fill: var(--xh-text-3);
  font-variant-numeric: tabular-nums;
}
.value {
  font-size: 13px;
  font-weight: 600;
  fill: var(--xh-text);
}
.grid {
  stroke: #eceef1;
}
.cross {
  stroke: #9ca3af;
}
.line {
  fill: none;
  stroke: var(--xh-primary);
  stroke-width: 2;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.dot {
  fill: var(--xh-primary);
  stroke: #fff;
  stroke-width: 2;
}
.tip {
  position: absolute;
  bottom: calc(100% - 20px);
  padding: 8px 10px;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  box-shadow: 0 4px 14px rgb(0 0 0 / 12%);
  font-size: 12px;
  line-height: 1.6;
  color: var(--xh-text-2);
  pointer-events: none;
  z-index: 2;
}
.tip-price {
  font-size: 15px;
  font-weight: 600;
  color: var(--xh-text);
}
</style>
