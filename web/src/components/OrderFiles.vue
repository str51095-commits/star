<script setup lang="ts">
import { ref } from 'vue';
import { showConfirmDialog, showToast } from 'vant';
import { api, errorMessage } from '../api';
import { fmtSize } from '../format';
import { shrinkPhoto } from '../photo';
import type { OrderFile } from '../types';

/** 合同、报价单、付款回单，费用的票据。照片先压缩再上传。 */
const props = withDefaults(defineProps<{ files: OrderFile[]; enabled: boolean; canEdit: boolean; ensureId: () => Promise<number | null>; title?: string; path?: string; base?: string }>(), {
  title: '合同 / 报价单',
  path: 'files',
  base: 'orders',
});
const emit = defineEmits<{ change: [files: OrderFile[]] }>();
const uploading = ref('');

async function upload(e: Event) {
  const input = e.target as HTMLInputElement;
  const list = [...(input.files ?? [])];
  input.value = '';
  let files = props.files;
  for (const [n, file] of list.entries()) {
    uploading.value = list.length > 1 ? `上传中 ${n + 1}/${list.length}` : '上传中…';
    try {
      const id = await props.ensureId();
      if (!id) {
        showToast('现在没有网，请有网时再上传');
        break;
      }
      const blob = await shrinkPhoto(file);
      if (blob.size > 20 * 1024 * 1024) {
        showToast(`${file.name} 太大，最多 20MB`);
        continue;
      }
      const name = blob === file ? file.name : file.name.replace(/\.\w+$/, '') + '.jpg';
      const r = await api.upload<{ id: number }>(`/${props.base}/${id}/${props.path}?name=${encodeURIComponent(name)}`, blob);
      files = [...files, { id: r.id, name, mime: blob.type, size: blob.size }];
      emit('change', files);
    } catch (err) {
      showToast({ message: errorMessage(err), duration: 3000 });
    }
  }
  uploading.value = '';
}
async function remove(f: OrderFile) {
  try {
    await showConfirmDialog({ title: '作废这个附件？', message: `"${f.name}"不再显示，记录会保留。`, confirmButtonText: '作废', confirmButtonColor: '#dc2626' });
    const id = await props.ensureId();
    if (!id) return;
    await api.post(`/${props.base}/${id}/${props.path}/${f.id}/void`);
    emit(
      'change',
      props.files.filter((x) => x.id !== f.id),
    );
  } catch (err) {
    if (err instanceof Error) showToast(errorMessage(err));
  }
}
</script>

<template>
  <div class="section-title">{{ title }}</div>
  <van-cell-group inset>
    <van-cell v-for="f in files" :key="f.id" center :label="fmtSize(f.size)">
      <template #title><a :href="`/api/attachments/${f.id}`" target="_blank" class="nav-link name">{{ f.name }}</a></template>
      <template v-if="canEdit" #right-icon><button type="button" class="nav-link plain muted" @click="remove(f)">作废</button></template>
    </van-cell>
    <van-cell v-if="canEdit && enabled" clickable>
      <label class="nav-link pick">
        <van-icon name="photograph" /> {{ uploading || '拍照或选文件' }}
        <input type="file" accept="image/*,application/pdf" multiple hidden :disabled="!!uploading" @change="upload" />
      </label>
    </van-cell>
    <van-cell v-else-if="!files.length" :title="enabled ? '没有上传' : '暂时不能上传'" :label="enabled ? undefined : '要先开通腾讯云 COS，才能上传附件'" />
  </van-cell-group>
</template>

<style scoped>
.name {
  word-break: break-all;
}
.pick {
  display: block;
  text-align: left;
  cursor: pointer;
}
</style>
