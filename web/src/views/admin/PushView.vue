<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import PageHeader from '../../components/PageHeader.vue';
import { api, errorMessage } from '../../api';
import { fmtRelative, fmtTime } from '../../format';
import { usePagedList } from '../../paged';
import type { PushRow, PushStatus } from '../../types';

const info = ref<PushStatus | null>(null);
const error = ref('');
const refreshing = ref(false);
const FILTERS = [
  { label: '全部', value: '' },
  { label: '排队中', value: 'queued,sending' },
  { label: '已送达', value: 'delivered' },
  { label: '没送到', value: 'failed,unconfirmed' },
  { label: '没有发', value: 'skipped' },
];
const status = ref('');
const list = usePagedList<PushRow>(() => `/admin/push/messages?status=${status.value}`);
const TAG = { queued: 'primary', sending: 'primary', sent: 'primary', delivered: 'success', unconfirmed: 'warning', failed: 'danger', skipped: 'default' } as const;

async function load() {
  try {
    info.value = await api.get<PushStatus>('/admin/push');
    error.value = '';
  } catch (err) {
    error.value = errorMessage(err);
  }
  await list.reload();
  refreshing.value = false;
}
onMounted(load);
watch(status, () => void list.reload());
</script>

<template>
  <div class="page">
    <PageHeader title="微信推送" back="/" />
    <van-pull-refresh v-model="refreshing" @refresh="load">
      <van-empty v-if="error" image="error" :description="error" />
      <template v-if="info">
        <van-notice-bar v-if="!info.workerAlive" wrapable :scrollable="false" color="#b91c1c" background="#fef2f2">后台任务没有在运行，消息发不出去。请运行 status.sh，把结果截图发给开发的人。</van-notice-bar>
        <van-notice-bar v-else-if="!info.configured" wrapable :scrollable="false">还没有设置消息令牌。请按"模块四更新和测试"的步骤，在服务器上运行 config-push.sh。</van-notice-bar>
        <van-notice-bar v-else-if="info.pausedUntil" wrapable :scrollable="false">推送账号被 PushPlus 限制，暂停到 {{ fmtTime(info.pausedUntil) }}，之后自动接着发。</van-notice-bar>
        <van-cell-group inset class="group">
          <van-cell title="今天已发" :value="`${info.used} / ${info.limit} 条`" label="和光伏平台共用 PushPlus 每天 200 条的额度" />
          <van-cell v-for="m in info.missing" :key="m.id" :title="`${m.name}（${m.roles.join('、')}）还没设置推送`" is-link :to="`/admin/users/${m.id}`" class="warn" />
        </van-cell-group>
        <div class="hint">推送只是提醒。不管有没有送到，事情都在"我的待办"里。晚上 10 点到早上 7 点只发加急的。</div>
      </template>
      <div class="section-title">推送记录</div>
      <div class="chips">
        <button v-for="f in FILTERS" :key="f.value" type="button" class="chip" :class="{ on: status === f.value }" @click="status = f.value">{{ f.label }}</button>
      </div>
      <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
        <div v-for="m in list.items.value" :key="m.id" class="card row">
          <div class="line">
            <b>发给 {{ m.user }}</b>
            <van-tag :type="TAG[m.status]" size="medium">{{ m.statusLabel }}</van-tag>
          </div>
          <div class="title">{{ m.title }}</div>
          <div class="muted small">
            {{ fmtRelative(m.sentAt ?? m.createdAt) }}<template v-if="m.attempts > 1"> · 发了 {{ m.attempts }} 次</template
            ><template v-if="m.nextAt && m.attempts"> · {{ fmtTime(m.nextAt) }} 后重发</template>
          </div>
          <div v-if="m.error" class="small" :class="m.status === 'failed' ? 'danger-text' : 'muted'">{{ m.error }}</div>
        </div>
      </van-list>
      <van-empty v-if="!list.loading.value && !list.items.value.length" image-size="80" :description="list.error.value || '没有记录'" />
    </van-pull-refresh>
  </div>
</template>

<style scoped>
.group {
  margin-top: 12px;
}
.group :deep(.van-cell__title) {
  flex: 2.5;
}
.warn {
  color: #b45309;
}
.line {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.title {
  margin-top: 6px;
  font-size: 15px;
  line-height: 1.5;
  word-break: break-all;
}
.small {
  margin-top: 4px;
  font-size: 13px;
}
</style>
