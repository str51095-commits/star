<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { showConfirmDialog, showToast } from 'vant';
import QRCode from 'qrcode';
import PageHeader from '../../components/PageHeader.vue';
import { api, errorMessage } from '../../api';
import { fmtTime } from '../../format';
import { session } from '../../session';
import type { InviteRow } from '../../types';

const invites = ref<InviteRow[]>([]);
const loading = ref(true);
const error = ref('');
const creating = ref(false);
const shown = ref<{ id: number; img: string; link: string; expiresAt: string } | null>(null);

async function load() {
  error.value = '';
  try {
    invites.value = (await api.get<{ invites: InviteRow[] }>('/admin/invites')).invites;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function inviteLink(code: string) {
  return `${window.location.origin}/register?code=${encodeURIComponent(code)}`;
}

/** 画一张"二维码 + 说明文字"的图片，长按就能保存或转发 */
async function makeImage(link: string, expiresAt: string): Promise<string> {
  const qr = document.createElement('canvas');
  await QRCode.toCanvas(qr, link, { width: 480, margin: 1, errorCorrectionLevel: 'M' });
  const W = 560;
  const H = 720;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, W, H);
  const font = '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif';
  g.fillStyle = '#1f2329';
  g.textAlign = 'center';
  g.font = `600 34px ${font}`;
  g.fillText(`${session.company}采购系统`, W / 2, 62);
  g.font = `26px ${font}`;
  g.fillStyle = '#4b5563';
  g.fillText('用微信扫码注册账号', W / 2, 106);
  g.drawImage(qr, (W - 480) / 2, 130, 480, 480);
  g.font = `24px ${font}`;
  g.fillStyle = '#dc2626';
  g.fillText(`有效期到 ${fmtTime(expiresAt)}`, W / 2, 660);
  g.fillStyle = '#6b7280';
  g.font = `20px ${font}`;
  g.fillText('注册后要等管理员审核通过才能登录', W / 2, 696);
  return c.toDataURL('image/png');
}

async function show(inv: { id: number; code: string; expiresAt: string }) {
  const link = inviteLink(inv.code);
  shown.value = { id: inv.id, link, expiresAt: inv.expiresAt, img: await makeImage(link, inv.expiresAt) };
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function create() {
  creating.value = true;
  try {
    const r = await api.post<{ id: number; code: string; expiresAt: string }>('/admin/invites');
    await show(r);
    await load();
  } catch (err) {
    showToast(errorMessage(err));
  } finally {
    creating.value = false;
  }
}

async function revoke(inv: InviteRow) {
  try {
    await showConfirmDialog({
      title: '作废邀请二维码',
      message: '作废后，这个二维码再扫就不能注册了（已经注册的人不受影响）。确定作废吗？',
      confirmButtonText: '确定作废',
      confirmButtonColor: '#dc2626',
    });
  } catch {
    return;
  }
  try {
    await api.post(`/admin/invites/${inv.id}/revoke`);
    if (shown.value?.id === inv.id) shown.value = null;
    showToast({ message: '已作废', type: 'success' });
    await load();
  } catch (err) {
    showToast(errorMessage(err));
  }
}

async function copyLink() {
  if (!shown.value) return;
  try {
    await navigator.clipboard.writeText(shown.value.link);
    showToast({ message: '注册链接已复制', type: 'success' });
  } catch {
    showToast('复制没成功');
  }
}
</script>

<template>
  <div class="page">
    <PageHeader title="邀请二维码" />

    <div v-if="shown" class="card qr-card">
      <img :src="shown.img" alt="邀请二维码" class="qr" />
      <div class="hint center">
        让新员工用<b>微信扫一扫</b>这个二维码注册。<br />
        不在身边的话：<b>长按图片</b>保存或转发给他。
      </div>
      <div class="qr-actions">
        <van-button size="small" round plain type="primary" @click="copyLink">复制注册链接</van-button>
        <van-button size="small" round plain @click="shown = null">收起</van-button>
      </div>
    </div>

    <div class="actions">
      <van-button type="primary" block round icon="qr" :loading="creating" @click="create">生成新的邀请二维码</van-button>
    </div>
    <div class="hint">
      每个二维码 7 天内有效，可以多人用。不想再让人注册了，就点「作废」。扫码注册的人都要你审核通过后才能登录，审核时分配角色。
    </div>

    <div class="section-title">最近生成的</div>
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="error" image="network" :description="error" />
    <van-cell-group v-else-if="invites.length" inset>
      <van-cell v-for="i in invites" :key="i.id" center>
        <template #title>
          <van-tag :type="i.state === 'active' ? 'success' : 'default'">{{ i.stateLabel }}</van-tag>
          <span class="used">已注册 {{ i.used }} 人</span>
        </template>
        <template #label>
          {{ i.creator }} 生成于 {{ fmtTime(i.createdAt) }}<br />
          有效期到 {{ fmtTime(i.expiresAt) }}
        </template>
        <template v-if="i.state === 'active' && i.code" #value>
          <div class="row-actions">
            <van-button size="mini" plain type="primary" @click="show({ id: i.id, code: i.code!, expiresAt: i.expiresAt })">显示</van-button>
            <van-button size="mini" plain type="danger" @click="revoke(i)">作废</van-button>
          </div>
        </template>
      </van-cell>
    </van-cell-group>
    <van-empty v-else description="还没有生成过邀请二维码" />
  </div>
</template>

<style scoped>
.qr-card {
  display: flex;
  flex-direction: column;
  align-items: center;
}
.qr {
  width: 100%;
  max-width: 320px;
  height: auto;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
}
.center {
  text-align: center;
}
.qr-actions {
  display: flex;
  gap: 12px;
}
.used {
  margin-left: 8px;
  font-size: 14px;
}
.row-actions {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
}
</style>
