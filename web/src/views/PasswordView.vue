<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { showDialog, showToast } from 'vant';
import PageHeader from '../components/PageHeader.vue';
import { api, errorMessage } from '../api';
import { clearMe, loadMe, session } from '../session';

const router = useRouter();
const forced = computed(() => session.me?.mustChangePassword === true);
const oldPassword = ref('');
const newPassword = ref('');
const newPassword2 = ref('');
const showPw = ref(false);
const loading = ref(false);
const error = ref('');

function check(): string {
  if (!oldPassword.value) return forced.value ? '请填写临时密码' : '请填写原密码';
  if (newPassword.value.length < 8) return '新密码至少 8 位';
  if (!/[A-Za-z]/.test(newPassword.value) || !/\d/.test(newPassword.value)) return '新密码要同时有字母和数字';
  if (newPassword.value !== newPassword2.value) return '两次输入的新密码不一样';
  if (newPassword.value === oldPassword.value) return '新密码不能和原密码一样';
  return '';
}

async function submit() {
  error.value = check();
  if (error.value) return;
  loading.value = true;
  try {
    const r = await api.post<{ otherDevicesLoggedOut: number }>('/auth/password', {
      oldPassword: oldPassword.value,
      newPassword: newPassword.value,
    });
    await loadMe();
    if (r.otherDevicesLoggedOut > 0) {
      await showDialog({
        title: '密码已修改',
        message: `你在其他 ${r.otherDevicesLoggedOut} 台手机或电脑上的登录已经退出，那边要用新密码重新登录。`,
      });
    } else {
      showToast({ message: '密码已修改', type: 'success' });
    }
    await router.replace('/');
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function logout() {
  try {
    await api.post('/auth/logout');
  } catch {
    // 忽略
  }
  clearMe();
  await router.replace('/login');
}
</script>

<template>
  <div class="page">
    <PageHeader title="修改密码" :back="forced ? false : '/mine'" />
    <van-notice-bar v-if="forced" wrapable :scrollable="false" left-icon="info-o">
      管理员刚给你重置了密码。请先设置一个只有你自己知道的新密码，然后才能继续使用。
    </van-notice-bar>

    <form @submit.prevent="submit">
      <van-cell-group inset class="group">
        <van-field
          v-model="oldPassword"
          :type="showPw ? 'text' : 'password'"
          :label="forced ? '临时密码' : '原密码'"
          :placeholder="forced ? '管理员告诉你的临时密码' : '现在用的密码'"
          maxlength="64"
          autocomplete="current-password"
          :right-icon="showPw ? 'eye-o' : 'closed-eye'"
          @click-right-icon="showPw = !showPw"
        />
        <van-field
          v-model="newPassword"
          :type="showPw ? 'text' : 'password'"
          label="新密码"
          placeholder="至少 8 位，要有字母和数字"
          maxlength="64"
          autocomplete="new-password"
        />
        <van-field
          v-model="newPassword2"
          :type="showPw ? 'text' : 'password'"
          label="确认新密码"
          placeholder="再输一次新密码"
          maxlength="64"
          autocomplete="new-password"
        />
      </van-cell-group>
      <div v-if="error" class="error">{{ error }}</div>
      <div class="actions">
        <van-button type="primary" block round native-type="submit" :loading="loading" loading-text="正在保存…">
          保存新密码
        </van-button>
        <van-button v-if="forced" block round plain @click="logout">先退出登录</van-button>
      </div>
    </form>
    <div class="hint">改完后，你在其他手机或电脑上的登录会自动退出，这台保持登录。</div>
  </div>
</template>

<style scoped>
.group {
  margin-top: 12px;
}
.error {
  margin: 12px 28px 0;
  color: var(--xh-danger);
  font-size: 14px;
}
</style>
