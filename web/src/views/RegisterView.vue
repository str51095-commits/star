<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { api, errorMessage } from '../api';

const route = useRoute();
const code = typeof route.query.code === 'string' ? route.query.code : '';

const state = ref<'loading' | 'invalid' | 'form' | 'done'>('loading');
const invalidMsg = ref('');
const company = ref('');
const name = ref('');
const phone = ref('');
const password = ref('');
const password2 = ref('');
const showPw = ref(false);
const loading = ref(false);
const error = ref('');

onMounted(async () => {
  if (!code) {
    invalidMsg.value = '没有找到邀请码。请用微信扫管理员给的邀请二维码打开这个页面。';
    state.value = 'invalid';
    return;
  }
  try {
    const r = await api.get<{ company: string }>(`/auth/invite/${encodeURIComponent(code)}`);
    company.value = r.company;
    state.value = 'form';
  } catch (err) {
    invalidMsg.value = errorMessage(err);
    state.value = 'invalid';
  }
});

function check(): string {
  if (!name.value.trim()) return '请填写姓名';
  const p = phone.value.replace(/[\s-]/g, '').replace(/^\+?86/, '');
  if (!/^1[3-9]\d{9}$/.test(p)) return '手机号格式不对，请填 11 位手机号';
  if (password.value.length < 8) return '密码至少 8 位';
  if (!/[A-Za-z]/.test(password.value) || !/\d/.test(password.value)) return '密码要同时有字母和数字';
  if (password.value !== password2.value) return '两次输入的密码不一样';
  return '';
}

async function submit() {
  error.value = check();
  if (error.value) return;
  loading.value = true;
  try {
    await api.post('/auth/register', { code, name: name.value, phone: phone.value, password: password.value });
    state.value = 'done';
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="page register">
    <div v-if="state === 'loading'" class="center-loading"><van-loading>正在打开…</van-loading></div>

    <van-empty v-else-if="state === 'invalid'" image="error" :description="invalidMsg">
      <router-link to="/login"><van-button round type="primary" plain>已有账号，去登录</van-button></router-link>
    </van-empty>

    <template v-else-if="state === 'form'">
      <div class="head">
        <div class="title">注册账号</div>
        <div class="muted">{{ company }} · 采购系统</div>
      </div>
      <form @submit.prevent="submit">
        <van-cell-group inset>
          <van-field v-model="name" label="姓名" placeholder="填真实姓名" maxlength="20" autocomplete="name" clearable />
          <van-field
            v-model="phone"
            type="tel"
            label="手机号"
            placeholder="以后用它登录"
            maxlength="16"
            autocomplete="tel"
            clearable
          />
          <van-field
            v-model="password"
            :type="showPw ? 'text' : 'password'"
            label="设置密码"
            placeholder="至少 8 位，要有字母和数字"
            maxlength="64"
            autocomplete="new-password"
            :right-icon="showPw ? 'eye-o' : 'closed-eye'"
            @click-right-icon="showPw = !showPw"
          />
          <van-field
            v-model="password2"
            :type="showPw ? 'text' : 'password'"
            label="确认密码"
            placeholder="再输一次"
            maxlength="64"
            autocomplete="new-password"
          />
        </van-cell-group>
        <div v-if="error" class="error">{{ error }}</div>
        <div class="actions">
          <van-button type="primary" block round native-type="submit" :loading="loading" loading-text="正在提交…">
            提交注册
          </van-button>
        </div>
      </form>
      <div class="hint">提交后要等管理员审核，审核通过就能用手机号和密码登录。</div>
    </template>

    <div v-else class="done">
      <van-icon name="clock-o" size="56" color="#1677ff" />
      <div class="done-title">注册成功，等待审核</div>
      <div class="hint">管理员审核通过后，你就能用手机号和刚才设置的密码登录。<br />可以先把系统添加到手机桌面，以后打开更方便。</div>
      <div class="actions">
        <router-link to="/install-guide"><van-button block round plain type="primary">怎么添加到桌面</van-button></router-link>
        <router-link to="/login"><van-button block round type="primary">去登录页</van-button></router-link>
      </div>
    </div>
  </div>
</template>

<style scoped>
.register {
  padding-top: 8vh;
}
.head {
  padding: 0 28px 20px;
}
.title {
  font-size: 24px;
  font-weight: 600;
  margin-bottom: 6px;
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
.done {
  text-align: center;
  padding: 40px 16px;
}
.done-title {
  font-size: 20px;
  font-weight: 600;
  margin: 16px 0 8px;
}
.done .actions a {
  display: block;
}
</style>
