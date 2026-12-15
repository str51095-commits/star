<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PageHeader from '../../components/PageHeader.vue';
import { api, errorMessage } from '../../api';
import { fmtRelative } from '../../format';
import type { UserRow, UserStatus } from '../../types';

const route = useRoute();
const router = useRouter();
const tabs: Array<{ key: UserStatus | 'all'; label: string }> = [
  { key: 'pending', label: '待审核' },
  { key: 'active', label: '在用' },
  { key: 'disabled', label: '已停用' },
  { key: 'rejected', label: '已拒绝' },
  { key: 'all', label: '全部' },
];
const initial = tabs.find((t) => t.key === route.query.status)?.key ?? 'active';
const active = ref<string>(initial);
const users = ref<UserRow[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const error = ref('');

async function load() {
  error.value = '';
  try {
    const r = await api.get<{ users: UserRow[] }>(`/admin/users?status=${active.value}`);
    users.value = r.users;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

watch(active, (v) => {
  loading.value = true;
  users.value = [];
  void router.replace({ query: { status: v } });
  void load();
});
onMounted(load);

const statusTagType: Record<UserStatus, 'warning' | 'success' | 'default' | 'danger'> = {
  pending: 'warning',
  active: 'success',
  disabled: 'default',
  rejected: 'danger',
};
</script>

<template>
  <div class="page">
    <PageHeader title="员工管理" back="/">
      <template #right>
        <router-link to="/admin/invites" class="nav-link"><van-icon name="qr" /> 邀请</router-link>
      </template>
    </PageHeader>
    <van-tabs v-model:active="active" sticky offset-top="46px">
      <van-tab v-for="t in tabs" :key="t.key" :name="t.key" :title="t.label" />
    </van-tabs>

    <van-pull-refresh v-model="refreshing" @refresh="load">
      <div v-if="loading" class="center-loading"><van-loading /></div>
      <van-empty v-else-if="error" image="network" :description="error" />
      <van-empty v-else-if="!users.length" :description="active === 'pending' ? '没有待审核的注册' : '这里还没有人'">
        <router-link v-if="active === 'pending' || active === 'active'" to="/admin/invites">
          <van-button round type="primary" size="small">生成邀请二维码</van-button>
        </router-link>
      </van-empty>
      <van-cell-group v-else inset class="list">
        <van-cell v-for="u in users" :key="u.id" is-link :to="`/admin/users/${u.id}`" center>
          <template #title>
            <span class="name">{{ u.name }}</span>
            <van-tag :type="statusTagType[u.status]" class="status">{{ u.statusLabel }}</van-tag>
            <van-tag v-if="u.locked" type="danger" plain class="status">已锁定</van-tag>
          </template>
          <template #label>
            <div>{{ u.phone }}</div>
            <div class="tags role-tags">
              <van-tag v-for="r in u.roleLabels" :key="r" plain type="primary">{{ r }}</van-tag>
              <span v-if="u.status === 'pending'" class="muted">注册于 {{ fmtRelative(u.createdAt) }}</span>
              <span v-else-if="u.status === 'active'" class="muted">最近使用：{{ fmtRelative(u.lastActiveAt) }}</span>
            </div>
          </template>
        </van-cell>
      </van-cell-group>
    </van-pull-refresh>
  </div>
</template>

<style scoped>
.nav-link {
  color: var(--xh-primary);
  font-size: 14px;
  text-decoration: none;
}
.list {
  margin-top: 12px;
}
.name {
  font-size: 16px;
  font-weight: 500;
  margin-right: 6px;
}
.status {
  margin-right: 4px;
  vertical-align: 2px;
}
.role-tags {
  margin-top: 4px;
  align-items: center;
}
</style>
