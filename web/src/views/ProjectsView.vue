<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../components/PageHeader.vue';
import { api, errorMessage } from '../api';
import type { Project } from '../types';

const items = ref<Project[]>([]);
const loading = ref(true);
const error = ref('');
const name = ref('');
const saving = ref(false);

async function load() {
  try {
    items.value = (await api.get<{ items: Project[] }>('/projects?all=1')).items;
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
    await api.post('/projects', { name: name.value });
    name.value = '';
    showToast({ message: '已新增', type: 'success' });
    await load();
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3000 });
  } finally {
    saving.value = false;
  }
}
async function toggle(p: Project) {
  const ending = p.status === 'active';
  if (ending) {
    try {
      await showConfirmDialog({ title: '标记为已结束？', message: `"${p.name}"以后填单时选不到，以前的单据不受影响。需要时可以恢复。`, confirmButtonText: '已结束' });
    } catch {
      return;
    }
  }
  try {
    await api.post(`/projects/${p.id}/${ending ? 'end' : 'reopen'}`);
    await load();
  } catch (err) {
    showToast(errorMessage(err));
  }
}
</script>

<template>
  <div class="page">
    <PageHeader title="项目管理" />
    <form @submit.prevent="add">
      <van-cell-group inset class="group">
        <van-field v-model="name" label="新项目" placeholder="项目名称" maxlength="100" center>
          <template #button><van-button size="small" type="primary" round native-type="submit" :loading="saving">新增</van-button></template>
        </van-field>
      </van-cell-group>
    </form>
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="error" image="error" :description="error" />
    <template v-for="s in ['active', 'ended'] as const" v-else :key="s">
      <template v-if="items.some((p) => p.status === s)">
        <div class="section-title">{{ s === 'active' ? '进行中' : '已结束' }}</div>
        <van-cell-group inset>
          <van-cell v-for="p in items.filter((x) => x.status === s)" :key="p.id" :title="p.name" :label="p.isStock ? '先买进仓库、以后再分给项目的，选这个' : undefined" center>
            <template v-if="!p.isStock" #value>
              <van-button size="small" round plain @click="toggle(p)">{{ s === 'active' ? '标记已结束' : '恢复' }}</van-button>
            </template>
          </van-cell>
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
  flex: 1.6;
}
</style>
