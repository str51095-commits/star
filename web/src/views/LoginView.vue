<script setup lang="ts">
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showDialog } from 'vant';
import { api, ApiError, errorMessage } from '../api';
import { applyMe, session } from '../session';
import type { MePayload } from '../types';

const route = useRoute();
const router = useRouter();
const phone = ref('');
const password = ref('');
const showPw = ref(false);
const loading = ref(false);
const error = ref('');

async function submit() {
  error.value = '';
  if (!phone.value.trim()) return (error.value = '请填写手机号');
  if (!password.value) return (error.value = '请填写密码');
  loading.value = true;
  try {
    const me = await api.post<MePayload>('/auth/login', { phone: phone.value, password: password.value });
    applyMe(me);
    if (me.user.mustChangePassword) {
      await router.replace('/password');
      return;
    }
    const redirect = typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/') ? route.query.redirect : '/';
    await router.replace(redirect);
  } catch (err) {
    // 等待审核、被拒、停用：用弹窗说清楚
    if (err instanceof ApiError && err.status === 403) {
      await showDialog({ title: '还不能登录', message: err.message, confirmButtonText: '知道了' });
    } else {
      error.value = errorMessage(err);
    }
  } finally {
    loading.value = false;
  }
}

function forgot() {
  void showDialog({
    title: '忘记密码',
    message: '请联系管理员，在"员工管理"里给你重置密码。拿到临时密码登录后，系统会让你马上改一个新密码。',
    confirmButtonText: '知道了',
  });
}
</script>

<template>
  <div class="login">
    <div class="brand">
      <img src="/icon-192.png" alt="" class="logo" />
      <div class="company">{{ session.company }}</div>
      <div class="system">采购系统</div>
    </div>

    <form class="form" @submit.prevent="submit">
      <van-cell-group inset>
        <van-field
          v-model="phone"
          type="tel"
          name="phone"
          label="手机号"
          placeholder="请输入手机号"
          maxlength="16"
          autocomplete="username"
          clearable
        />
        <van-field
          v-model="password"
          :type="showPw ? 'text' : 'password'"
          name="password"
          label="密码"
          placeholder="请输入密码"
          maxlength="64"
          autocomplete="current-password"
          :right-icon="showPw ? 'eye-o' : 'closed-eye'"
          @click-right-icon="showPw = !showPw"
        />
      </van-cell-group>

      <div v-if="error" class="error">{{ error }}</div>

      <div class="actions">
        <van-button type="primary" block round native-type="submit" :loading="loading" loading-text="正在登录…">
          登录
        </van-button>
      </div>
    </form>

    <div class="links">
      <a href="javascript:;" @click="forgot">忘记密码？</a>
      <router-link to="/install-guide">怎么添加到手机桌面</router-link>
    </div>
    <div class="hint center">第一次使用？请找管理员要"邀请二维码"，用微信扫码注册。<br />登录一次后 30 天内不用再输密码。</div>
  </div>
</template>

<style scoped>
.login {
  min-height: 100vh;
  padding-top: 12vh;
  padding-bottom: 40px;
}
.brand {
  text-align: center;
  margin-bottom: 28px;
}
.logo {
  width: 64px;
  height: 64px;
  border-radius: 16px;
}
.company {
  margin-top: 12px;
  font-size: 15px;
  color: var(--xh-text-2);
}
.system {
  margin-top: 4px;
  font-size: 24px;
  font-weight: 600;
}
.error {
  margin: 12px 28px 0;
  color: var(--xh-danger);
  font-size: 14px;
  line-height: 1.5;
}
.actions {
  padding: 20px 16px 8px;
}
.links {
  display: flex;
  justify-content: space-between;
  padding: 8px 28px;
  font-size: 14px;
}
.links a {
  color: var(--xh-primary);
  text-decoration: none;
}
.center {
  text-align: center;
  margin-top: 24px;
}
</style>
