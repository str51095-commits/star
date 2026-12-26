<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, errorMessage } from '../../api';
import type { Project } from '../../types';

/** 项目经理只看到自己的项目；总经理、管理员、采购员能新增 */
const router = useRouter();
const items = ref<Project[]>([]);
const canManage = ref(false);
const loading = ref(true);
const error = ref('');
const name = ref('');
const saving = ref(false);

async function load() {
  try {
    const r = await api.get<{ items: Project[]; canManage: boolean }>('/projects?all=1&mine=1');
    items.value = r.items;
    canManage.value = r.canManage;
    error.value = '';
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}
onMounted(load);

async function add() {
  if (!name.value.trim()) {
    showToast('请填写项目名称');
    return;
  }
  saving.value = true;
  try {
    const r = await api.post<{ id: number }>('/projects', { name: name.value });
    showToast({ message: '已新增', type: 'success' });
    await router.push(`/projects/${r.id}`);
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3000 });
  } finally {
    saving.value = false;
  }
}
const note = (p: Project) => (p.isStock ? '先买进仓库、以后再分给项目的，选这个' : [p.manager ? `项目经理 ${p.manager}` : '还没指定项目经理', p.hasList ? '有用料清单' : '还没上传清单'].join(' · '));
</script>

<template>
  <div class="page">
    <PageHeader title="项目" />
    <form v-if="canManage" @submit.prevent="add">
      <van-cell-group inset class="group">
        <van-field v-model="name" label="新项目" placeholder="项目名称" maxlength="100" center>
          <template #button><van-button size="small" type="primary" round native-type="submit" :loading="saving">新增</van-button></template>
        </van-field>
      </van-cell-group>
    </form>
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="error" image="error" :description="error" />
    <van-empty v-else-if="!items.length" description="还没有分给你的项目，请总经理或管理员在项目里指定你当项目经理" />
    <template v-for="s in ['active', 'ended'] as const" v-else :key="s">
      <template v-if="items.some((p) => p.status === s)">
        <div class="section-title">{{ s === 'active' ? '进行中' : '已结束' }}</div>
        <van-cell-group inset>
          <van-cell v-for="p in items.filter((x) => x.status === s)" :key="p.id" :title="p.name" :label="note(p)" center :is-link="!p.isStock" :to="p.isStock ? undefined : `/projects/${p.id}`" />
        </van-cell-group>
      </template>
    </template>
  </div>
</template>

<style scoped>
.group {
  margin-top: 12px;
}
:deep(.van-cell__title) {
  word-break: break-all;
}
</style>
