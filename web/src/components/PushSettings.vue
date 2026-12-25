<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { showDialog, showToast } from 'vant';
import { api, errorMessage } from '../api';
import type { PushRow, UserDetail } from '../types';

/** 员工资料里的微信推送设置：推送方式、好友令牌、发送测试消息 */
type Mode = UserDetail['user']['pushMode'];
const props = defineProps<{ userId: number; mode: Mode; tokenTail: string | null }>();
const emit = defineEmits<{ saved: [] }>();

const MODES: Array<{ value: Mode; label: string; hint: string }> = [
  { value: 'none', label: '不推送', hint: '只在系统的"我的待办"里看' },
  { value: 'friend', label: '推送账号的好友', hint: '先加推送账号为好友，再把好友令牌填在下面' },
  { value: 'owner', label: '推送账号本人', hint: 'PushPlus 就是用这个人的微信注册的，不用填令牌' },
];
const mode = ref<Mode>(props.mode);
const token = ref('');
watch(
  () => [props.mode, props.tokenTail],
  () => {
    mode.value = props.mode;
    token.value = '';
  },
);
const changed = computed(() => mode.value !== props.mode || (mode.value === 'friend' && !!token.value.trim()));

const saving = ref(false);
async function save() {
  if (mode.value === 'friend' && !token.value.trim() && !props.tokenTail) {
    showToast('请填写好友令牌');
    return;
  }
  saving.value = true;
  try {
    await api.put(`/admin/users/${props.userId}/push`, { mode: mode.value, ...(mode.value === 'friend' && token.value.trim() ? { token: token.value.trim() } : {}) });
    showToast({ message: '推送设置已保存', type: 'success' });
    emit('saved');
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3500 });
  } finally {
    saving.value = false;
  }
}

const testing = ref('');
let gone = false;
onBeforeUnmount(() => (gone = true));
async function test() {
  testing.value = '正在发送…';
  try {
    const { messageId } = await api.post<{ messageId: number }>(`/admin/users/${props.userId}/push-test`);
    // 一般几秒就有结果；一分钟还没有就让人自己看微信
    for (let i = 0; i < 30 && !gone; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const m = await api.get<PushRow>(`/admin/push/messages/${messageId}`);
      if (gone) return;
      if (m.status === 'sent') testing.value = '已发出，等送达结果…';
      if (m.status === 'delivered') {
        void showDialog({ title: '已送达', message: '请在微信里确认收到了，并点开里面的链接试试。' });
        return;
      }
      if (m.status === 'failed' || m.status === 'skipped') {
        void showDialog({ title: '没有发出去', message: m.error ?? '没有说明原因' });
        return;
      }
    }
    if (!gone) void showDialog({ title: '还没有结果', message: '请看一下微信有没有收到。过一会儿可以在"微信推送"页面看这条消息的状态。' });
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3500 });
  } finally {
    testing.value = '';
  }
}
</script>

<template>
  <div class="section-title">微信推送</div>
  <van-cell-group inset>
    <van-radio-group v-model="mode">
      <van-cell v-for="m in MODES" :key="m.value" :title="m.label" :label="m.hint" clickable center @click="mode = m.value">
        <template #right-icon><van-radio :name="m.value" @click.stop /></template>
      </van-cell>
    </van-radio-group>
    <van-field
      v-if="mode === 'friend'"
      v-model="token"
      label="好友令牌"
      maxlength="100"
      autocomplete="off"
      autocapitalize="off"
      :placeholder="tokenTail ? `已填（最后 4 位 ${tokenTail}），要换再填` : '从 PushPlus 好友列表里复制'"
    />
  </van-cell-group>
  <div class="actions">
    <van-button block round type="primary" :disabled="!changed" :loading="saving" @click="save">保存推送设置</van-button>
    <van-button v-if="mode !== 'none' && !changed" block round plain type="primary" :loading="!!testing" :loading-text="testing" @click="test">发送测试消息</van-button>
  </div>
</template>
