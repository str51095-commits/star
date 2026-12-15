<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, errorMessage } from '../../api';
import { fmtSize, fmtTime } from '../../format';
import type { AlertRow, SystemStatus } from '../../types';

const status = ref<SystemStatus | null>(null);
const alerts = ref<{ open: AlertRow[]; resolved: AlertRow[] }>({ open: [], resolved: [] });
const loading = ref(true);
const refreshing = ref(false);
const error = ref('');
const showResolved = ref(false);

async function load() {
  error.value = '';
  try {
    const [s, a] = await Promise.all([
      api.get<SystemStatus>('/admin/system'),
      api.get<{ open: AlertRow[]; resolved: AlertRow[] }>('/admin/alerts'),
    ]);
    status.value = s;
    alerts.value = a;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}
onMounted(load);

const backupOk = computed(() => {
  const b = status.value?.backup;
  if (!b?.last) return false;
  return Date.now() - new Date(b.last.fileTime).getTime() < 26 * 3600 * 1000;
});

async function resolve(a: AlertRow) {
  try {
    await showConfirmDialog({
      title: '标记为已处理',
      message: '确认问题已经解决了吗？如果问题还在，系统过一会儿会重新提醒。',
    });
  } catch {
    return;
  }
  try {
    await api.post(`/admin/alerts/${a.id}/resolve`);
    showToast({ message: '已标记', type: 'success' });
    await load();
  } catch (err) {
    showToast(errorMessage(err));
  }
}
</script>

<template>
  <div class="page">
    <PageHeader title="系统状态" back="/" />
    <van-pull-refresh v-model="refreshing" @refresh="load">
      <div v-if="loading" class="center-loading"><van-loading /></div>
      <van-empty v-else-if="error || !status" image="network" :description="error" />
      <template v-else>
        <template v-if="alerts.open.length">
          <div class="section-title danger-text">需要处理的问题</div>
          <van-cell-group inset>
            <van-cell v-for="a in alerts.open" :key="a.id" :title="a.title" :label="`${a.detail ?? ''}\n最近一次发现：${fmtTime(a.lastSeenAt)}`" class="alert">
              <template #icon><van-icon name="warning-o" color="#d97706" class="alert-icon" /></template>
              <template #value>
                <van-button size="mini" plain type="primary" @click="resolve(a)">已处理</van-button>
              </template>
            </van-cell>
          </van-cell-group>
        </template>

        <div class="section-title">数据库备份（每天凌晨 3 点自动做）</div>
        <van-cell-group inset>
          <van-cell title="最近一次备份">
            <template #value>
              <span :class="backupOk ? 'ok' : 'danger-text'">
                {{ status.backup.last ? fmtTime(status.backup.last.fileTime) : '还没有' }}
              </span>
            </template>
          </van-cell>
          <template v-if="status.backup.last">
            <van-cell title="备份状态" :value="status.backup.last.statusLabel" />
            <van-cell title="文件大小" :value="fmtSize(status.backup.last.size)" />
            <van-cell v-if="status.backup.last.error" title="出错原因" :label="status.backup.last.error" />
          </template>
          <van-cell title="上传到腾讯云 COS">
            <template #value>
              <span v-if="!status.backup.cosConfigured" class="danger-text">还没设置</span>
              <span v-else>{{ status.backup.lastUploadedAt ? '最近 ' + fmtTime(status.backup.lastUploadedAt) : '还没有上传过' }}</span>
            </template>
          </van-cell>
        </van-cell-group>
        <div class="hint">
          备份文件在服务器上留 7 天，上传到 COS 的留 30 天。超过 26 小时没有新备份，首页会提醒你。
        </div>

        <div class="section-title">HTTPS 证书（自动续期）</div>
        <van-cell-group inset>
          <template v-if="status.cert.exists">
            <van-cell title="有效期到" :value="fmtTime(status.cert.validTo)" />
            <van-cell title="还剩">
              <template #value>
                <span :class="(status.cert.daysLeft ?? 0) < 2 ? 'danger-text' : 'ok'">{{ status.cert.daysLeft }} 天</span>
              </template>
            </van-cell>
          </template>
          <van-cell v-else title="证书" value="还没申请到" value-class="danger-text" />
        </van-cell-group>
        <div class="hint">
          IP 地址的证书每张只有 6 天左右有效期，系统定时检查、快到期就自动换新，不用你管。只有剩余不到 2 天时才说明自动续期出了问题，首页会提醒。
        </div>

        <template v-if="alerts.resolved.length">
          <div class="section-title">
            <a href="javascript:;" @click="showResolved = !showResolved">
              {{ showResolved ? '收起' : '查看' }}已处理的提醒（{{ alerts.resolved.length }}）
            </a>
          </div>
          <van-cell-group v-if="showResolved" inset>
            <van-cell v-for="a in alerts.resolved" :key="a.id" :title="a.title" :label="`处理于 ${fmtTime(a.resolvedAt)}`" />
          </van-cell-group>
        </template>
      </template>
    </van-pull-refresh>
  </div>
</template>

<style scoped>
.ok {
  color: var(--xh-success);
}
.alert :deep(.van-cell__label) {
  white-space: pre-line;
}
.alert-icon {
  margin-right: 8px;
  font-size: 18px;
  line-height: inherit;
}
.section-title a {
  color: var(--xh-primary);
  text-decoration: none;
}
</style>
