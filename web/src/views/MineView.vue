<script setup lang="ts">
import { useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import { api, errorMessage } from '../api';
import { clearMe, session } from '../session';

const router = useRouter();

async function logout() {
  try {
    await showConfirmDialog({ title: '退出登录', message: '退出后要重新输入手机号和密码才能进来。确定退出吗？' });
  } catch {
    return;
  }
  try {
    await api.post('/auth/logout');
  } catch (err) {
    showToast(errorMessage(err));
  }
  clearMe();
  await router.replace('/login');
}
</script>

<template>
  <div class="page with-tabbar">
    <div class="me">
      <div class="avatar">{{ session.me?.name.slice(-2) }}</div>
      <div>
        <div class="name">{{ session.me?.name }}</div>
        <div class="muted phone">{{ session.me?.phone }}</div>
        <div class="tags">
          <van-tag v-for="r in session.me?.roleLabels" :key="r" type="primary" plain>{{ r }}</van-tag>
        </div>
      </div>
    </div>

    <van-cell-group inset>
      <van-cell title="修改密码" icon="lock" is-link to="/password" />
      <van-cell title="添加到手机桌面" icon="apps-o" is-link to="/install-guide" />
    </van-cell-group>

    <div class="actions">
      <van-button block round @click="logout">退出登录</van-button>
    </div>
    <div class="hint center">{{ session.company }} · 采购系统</div>
  </div>
</template>

<style scoped>
.me {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 28px 20px 20px;
}
.avatar {
  width: 56px;
  height: 56px;
  border-radius: 50%;
  background: var(--xh-primary);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  flex-shrink: 0;
}
.name {
  font-size: 20px;
  font-weight: 600;
}
.phone {
  margin: 4px 0 6px;
  font-size: 14px;
}
.center {
  text-align: center;
}
</style>
