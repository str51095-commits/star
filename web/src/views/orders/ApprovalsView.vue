<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { showConfirmDialog, showDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, errorMessage } from '../../api';
import { fmtRelative } from '../../format';
import { comma, fenText, toScaled } from '../../money';
import type { PendingRow } from '../../types';

const router = useRouter();
const items = ref<PendingRow[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const error = ref('');
const picked = ref<number[]>([]);
const busy = ref(false);

async function load() {
  try {
    items.value = (await api.get<{ items: PendingRow[] }>('/orders/pending')).items;
    picked.value = picked.value.filter((id) => items.value.some((o) => o.id === id && o.batch));
    error.value = '';
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}
onMounted(load);

const batchable = computed(() => items.value.filter((o) => o.batch));
const chosen = computed(() => items.value.filter((o) => picked.value.includes(o.id)));
const total = computed(() => fenText(chosen.value.reduce((a, o) => a + (toScaled(o.total, 2) ?? 0n), 0n)));
const allOn = computed(() => batchable.value.length > 0 && chosen.value.length === batchable.value.length);
function toggle(id: number) {
  picked.value = picked.value.includes(id) ? picked.value.filter((x) => x !== id) : [...picked.value, id];
}
function toggleAll() {
  picked.value = allOn.value ? [] : batchable.value.map((o) => o.id);
}

async function approve() {
  const list = chosen.value;
  try {
    await showConfirmDialog({ title: `批准这 ${list.length} 张单？`, message: `合计 ${total.value} 元。批准后直接到财务付款。`, confirmButtonText: '批准' });
  } catch {
    return;
  }
  busy.value = true;
  try {
    const r = await api.post<{ approved: number; failed: Array<{ id: number; error: string }> }>('/orders/batch-approve', { items: list.map((o) => ({ id: o.id, version: o.version })) });
    picked.value = [];
    if (r.failed.length) {
      const no = new Map(list.map((o) => [o.id, o.orderNo]));
      await showDialog({ title: `批准了 ${r.approved} 张，${r.failed.length} 张没批准`, message: r.failed.map((f) => `${no.get(f.id)}：${f.error}`).join('\n'), messageAlign: 'left' });
    } else showToast({ message: `已批准 ${r.approved} 张`, type: 'success' });
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3000 });
  } finally {
    busy.value = false;
    await load();
  }
}
</script>

<template>
  <div class="page with-bar">
    <PageHeader title="待审批" back="/" />
    <van-pull-refresh v-model="refreshing" @refresh="load">
      <div v-if="loading" class="center-loading"><van-loading /></div>
      <van-empty v-else-if="error" image="error" :description="error" />
      <van-empty v-else-if="!items.length" description="没有要审批的单" />
      <template v-else>
        <div class="hint">加急、有新供应商或涨价超过 10% 的，要单张打开看。</div>
        <div v-for="o in items" :key="o.id" class="card row">
          <button type="button" class="tick" :disabled="!o.batch" :aria-label="o.batch ? '勾选' : '不能勾选'" @click="toggle(o.id)">
            <van-checkbox :model-value="picked.includes(o.id)" :disabled="!o.batch" icon-size="24" />
          </button>
          <div class="body" @click="router.push(`/o/${o.orderNo}`)">
            <div class="line">
              <b class="sum">{{ o.summary }}</b>
              <b class="money">{{ comma(o.total) }}</b>
            </div>
            <div class="muted small">{{ o.project }} · {{ o.supplier }}</div>
            <div class="muted small">{{ o.creator }} · {{ fmtRelative(o.submittedAt) }} · {{ o.orderNo }}</div>
            <div class="tags">
              <van-tag v-if="o.flags.urgent" type="danger" size="medium">加急</van-tag>
              <van-tag v-if="o.flags.newSupplier" type="primary" size="medium">新供应商</van-tag>
              <van-tag v-if="o.flags.overRise" type="danger" plain size="medium">涨价超过 10%</van-tag>
              <van-tag v-if="o.overList" type="warning" plain size="medium">超出清单</van-tag>
              <span v-if="o.flags.maxPct && o.flags.maxPct !== '0.0'" class="small" :class="o.flags.maxPct.startsWith('+') ? 'up' : 'down'">比上次 {{ o.flags.maxPct }}%</span>
              <span v-if="!o.batch" class="small link">单张查看 ›</span>
            </div>
          </div>
        </div>
      </template>
    </van-pull-refresh>
    <div v-if="batchable.length" class="bottom-bar">
      <button type="button" class="nav-link plain" @click="toggleAll">{{ allOn ? '全不选' : '全选' }}</button>
      <div class="picked">
        <template v-if="chosen.length">已选 {{ chosen.length }} 张<br />合计 <b>{{ total }}</b></template>
        <span v-else class="muted">勾选后可以一起批准</span>
      </div>
      <van-button type="primary" round :disabled="!chosen.length" :loading="busy" @click="approve">批量批准</van-button>
    </div>
  </div>
</template>

<style scoped>
.row {
  display: flex;
  gap: 4px;
  padding-left: 4px;
}
.tick {
  flex: none;
  padding: 0 10px;
  border: 0;
  background: none;
}
.tick .van-checkbox {
  pointer-events: none;
}
.body {
  flex: 1;
  min-width: 0;
  cursor: pointer;
}
.line {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.sum {
  font-size: 16px;
  word-break: break-all;
}
.money {
  flex: none;
  font-size: 17px;
}
.small {
  margin-top: 4px;
  font-size: 13px;
}
.tags {
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
.tags .small {
  margin: 0;
}
.link {
  color: var(--xh-primary);
}
.picked {
  flex: 1.2;
  font-size: 13px;
  line-height: 1.5;
}
</style>
