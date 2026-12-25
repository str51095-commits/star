<script setup lang="ts">
import { ref, watch } from 'vue';
import { showToast } from 'vant';

/** 必须写原因的操作：驳回、作废 */
const show = defineModel<boolean>('show', { required: true });
const props = defineProps<{ title: string; hint?: string; confirmText: string; action: (reason: string) => Promise<boolean> }>();
const reason = ref('');
watch(show, (v) => v && (reason.value = ''));
async function beforeClose(a: string) {
  if (a !== 'confirm') return true;
  if (!reason.value.trim()) {
    showToast('请写明原因');
    return false;
  }
  return props.action(reason.value);
}
</script>

<template>
  <van-dialog v-model:show="show" :title="title" show-cancel-button :confirm-button-text="confirmText" confirm-button-color="#dc2626" :before-close="beforeClose">
    <div v-if="hint" class="hint">{{ hint }}</div>
    <van-field v-model="reason" type="textarea" rows="3" autosize maxlength="200" placeholder="写明原因（必填）" class="reason" />
  </van-dialog>
</template>

<style scoped>
.reason {
  margin: 8px 0;
}
</style>
