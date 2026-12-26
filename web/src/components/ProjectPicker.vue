<script setup lang="ts">
import { ref, watch } from 'vue';
import { api, errorMessage } from '../api';
import type { Project } from '../types';

/** 选领用、退库的项目。"仓库备货"不是真的用货的项目，不列出来；退库可以选已经结束的。 */
const show = defineModel<boolean>('show', { required: true });
const props = defineProps<{ current: number | null; ended?: boolean }>();
const emit = defineEmits<{ pick: [p: Project] }>();
const items = ref<Project[] | null>(null);
const error = ref('');
watch(show, async (v) => {
  if (!v) return;
  error.value = '';
  try {
    items.value = (await api.get<{ items: Project[] }>(`/projects${props.ended ? '?all=1' : ''}`)).items.filter((p) => !p.isStock);
  } catch (err) {
    error.value = errorMessage(err);
  }
});
function pick(p: Project) {
  emit('pick', p);
  show.value = false;
}
</script>

<template>
  <van-popup v-model:show="show" position="bottom" round closeable class="picker projects">
    <div class="sheet-title">选择项目</div>
    <div class="picker-list">
      <van-empty v-if="error" image="network" image-size="80" :description="error" />
      <div v-else-if="!items" class="center-loading"><van-loading /></div>
      <template v-else>
        <van-cell v-for="p in items" :key="p.id" :title="p.name" :label="p.status === 'ended' ? '已结束' : undefined" clickable @click="pick(p)">
          <template v-if="p.id === current" #right-icon><van-icon name="success" color="#1677ff" /></template>
        </van-cell>
        <div class="hint">没有你要的项目？请采购员或管理员新增。</div>
      </template>
    </div>
  </van-popup>
</template>

<style scoped>
.projects {
  height: 70%;
}
</style>
