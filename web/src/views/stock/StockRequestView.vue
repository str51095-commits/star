<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import ReasonDialog from '../../components/ReasonDialog.vue';
import { api, ApiError, errorMessage } from '../../api';
import { fmtTime, requestTag } from '../../format';
import { comma } from '../../money';
import type { StockRequestDetail } from '../../types';

const route = useRoute();
const id = computed(() => Number(route.params.id));
const d = ref<StockRequestDetail | null>(null);
const error = ref('');
async function load() {
  error.value = '';
  try {
    d.value = await api.get<StockRequestDetail>(`/stock/requests/${id.value}`);
  } catch (err) {
    error.value = errorMessage(err);
  }
}
onMounted(load);

const busy = ref('');
async function act(path: string, done: string, body: object = {}): Promise<boolean> {
  if (busy.value) return false;
  busy.value = path;
  try {
    await api.post(`/stock/requests/${id.value}/${path}`, body);
    showToast({ message: done, type: 'success' });
    await load();
    return true;
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 4000 });
    if (err instanceof ApiError && err.status === 409) await load();
    return false;
  } finally {
    busy.value = '';
  }
}
const issue = computed(() => d.value?.type === 'issue');
async function confirm() {
  try {
    await showConfirmDialog({
      title: issue.value ? '货已经交给对方了？' : '货已经收进仓库了？',
      message: `${d.value!.items.map((i) => `${[i.name, i.spec].filter(Boolean).join(' ')}：${i.quantity} ${i.unit}${i.list?.over ? `（超出清单 ${i.list.over}）` : i.list && !i.list.inList ? '（不在清单里）' : ''}`).join('\n')}\n\n确认后库存马上${issue.value ? '减少' : '增加'}。`,
      messageAlign: 'left',
      confirmButtonText: issue.value ? '确认出库' : '确认入库',
    });
  } catch {
    return;
  }
  await act('confirm', issue.value ? '已出库' : '已入库');
}
const rejectOpen = ref(false);
async function cancel() {
  try {
    await showConfirmDialog({ title: '撤销这张单？', message: '撤销后不能恢复，要用的话重新填一张。', confirmButtonText: '撤销', confirmButtonColor: '#dc2626' });
  } catch {
    return;
  }
  await act('cancel', '已撤销');
}
</script>

<template>
  <div class="page" :class="{ 'with-bar': d?.can.confirm }">
    <PageHeader :title="d ? `${d.typeLabel}单` : '领用和退库'" />
    <van-empty v-if="error" image="error" :description="error" />
    <div v-else-if="!d" class="center-loading"><van-loading /></div>
    <template v-else>
      <div class="card">
        <div class="line">
          <span class="muted">{{ d.docNo }}</span>
          <van-tag :type="requestTag[d.status]" size="large">{{ d.statusLabel }}</van-tag>
        </div>
        <div class="title">{{ d.project }}</div>
        <div v-if="d.rejectReason" class="note">退回原因：{{ d.rejectReason }}</div>
        <dl>
          <dt>{{ d.typeLabel }}人</dt>
          <dd>{{ d.creator }}</dd>
          <dt>提交时间</dt>
          <dd>{{ fmtTime(d.createdAt) }}</dd>
          <template v-if="d.status === 'done'">
            <dt>仓管</dt>
            <dd>{{ d.handler }} · {{ fmtTime(d.handledAt) }}</dd>
            <dt>{{ issue ? '出库单' : '入库单' }}</dt>
            <dd>{{ d.stockDocNo }}</dd>
          </template>
          <template v-if="d.remark">
            <dt>备注</dt>
            <dd>{{ d.remark }}</dd>
          </template>
        </dl>
      </div>
      <div class="section-title">物资（{{ d.items.length }} 种）</div>
      <van-cell-group inset>
        <van-cell v-for="i in d.items" :key="i.id" center :to="`/materials/${i.materialId}`">
          <template #title>
            <div class="name">{{ i.name }}</div>
            <div class="muted">{{ i.spec || '没填规格' }}</div>
          </template>
          <template #value>
            <div class="qty">{{ i.quantity }} <small>{{ i.unit }}</small></div>
            <div v-if="d.status === 'pending'" class="small" :class="{ 'danger-text': i.short }">仓库还有 {{ i.stock }}{{ i.short ? '，不够' : '' }}</div>
            <div v-if="i.list?.over" class="small danger-text">超出清单 {{ comma(i.list.over) }} {{ i.unit }}</div>
            <div v-else-if="i.list && !i.list.inList" class="small danger-text">不在清单里</div>
            <div v-if="i.list?.inList" class="small">清单 {{ comma(i.list.need!) }}，已领 {{ comma(i.list.issued!) }}</div>
          </template>
        </van-cell>
      </van-cell-group>
      <div v-if="d.status === 'pending' && !d.can.confirm" class="hint">等仓管确认。{{ issue ? '去仓库拿货时请仓管点一下确认。' : '把货带到仓库，仓管点清后确认。' }}</div>
      <div v-if="d.status === 'done' && issue" class="hint">没用完的、领多了的，填一张退库单退回仓库。</div>

      <div class="section-title">操作记录</div>
      <van-cell-group inset>
        <van-cell v-for="l in d.logs" :key="l.id" :title="`${l.operator ?? '系统'} ${l.actionLabel}`" :label="[fmtTime(l.createdAt), l.reason && `原因：${l.reason}`].filter(Boolean).join('\n')" class="log" />
      </van-cell-group>
      <div v-if="d.can.cancel" class="actions"><van-button block round plain type="danger" :loading="busy === 'cancel'" @click="cancel">撤销</van-button></div>

      <div v-if="d.can.confirm" class="bottom-bar">
        <van-button round plain type="danger" :disabled="!!busy" @click="rejectOpen = true">退回</van-button>
        <van-button round type="primary" :loading="busy === 'confirm'" @click="confirm">{{ issue ? '确认出库' : '确认入库' }}</van-button>
      </div>
    </template>
    <ReasonDialog v-model:show="rejectOpen" title="退回这张单" hint="库存不变，对方能看到原因。" confirm-text="退回" :action="(reason) => act('reject', '已退回', { reason })" />
  </div>
</template>

<style scoped>
.line {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.title {
  margin-top: 6px;
  font-size: 20px;
  font-weight: 600;
  word-break: break-all;
}
.note {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 14px;
}
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 8px 16px;
  margin: 14px 0 0;
  font-size: 15px;
}
dt {
  color: var(--xh-text-3);
}
dd {
  margin: 0;
  word-break: break-all;
}
.name {
  font-size: 16px;
  font-weight: 500;
}
:deep(.van-cell__title) {
  flex: 1.5;
  word-break: break-all;
}
.qty {
  font-size: 19px;
  font-weight: 600;
  color: var(--xh-text);
}
.qty small {
  font-size: 13px;
  font-weight: 400;
}
.small {
  font-size: 12px;
}
.log :deep(.van-cell__label) {
  white-space: pre-wrap;
}
</style>
