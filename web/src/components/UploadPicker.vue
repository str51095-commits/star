<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { showImagePreview, showToast } from 'vant';
import { api, errorMessage } from '../api';
import { shrinkPhoto } from '../photo';

/** 选好就先传上去，提交时只带编号。照片先压缩。 */
const props = defineProps<{ path: string; label: string; photoOnly?: boolean }>();
const ids = defineModel<number[]>({ required: true });
interface Picked {
  key: number;
  name: string;
  /** 图片的预览，PDF 没有 */
  url: string;
  id: number;
}
const list = ref<Picked[]>([]);
const busy = computed(() => list.value.some((p) => !p.id));
defineExpose({ busy });
let seq = 0;

const sync = () => (ids.value = list.value.filter((p) => p.id).map((p) => p.id));
async function pick(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = '';
  const added = files.map((file) => {
    const p: Picked = { key: ++seq, name: file.name, url: file.type.startsWith('image/') ? URL.createObjectURL(file) : '', id: 0 };
    list.value.push(p);
    return { file, key: p.key };
  });
  for (const { file, key } of added) {
    try {
      const blob = await shrinkPhoto(file);
      const name = blob === file ? file.name : file.name.replace(/\.\w+$/, '') + '.jpg';
      const r = await api.upload<{ id: number }>(`${props.path}?name=${encodeURIComponent(name)}`, blob);
      const p = list.value.find((x) => x.key === key);
      if (p) p.id = r.id;
    } catch (err) {
      drop(key);
      showToast({ message: `${file.name} 没传上去：${errorMessage(err)}`, duration: 3500 });
    }
  }
  sync();
}
function drop(key: number) {
  const n = list.value.findIndex((p) => p.key === key);
  if (n < 0) return;
  if (list.value[n]!.url) URL.revokeObjectURL(list.value[n]!.url);
  list.value.splice(n, 1);
  sync();
}
onBeforeUnmount(() => list.value.forEach((p) => p.url && URL.revokeObjectURL(p.url)));
</script>

<template>
  <div class="picker-row">
    <div v-for="p in list" :key="p.key" class="cell">
      <img v-if="p.url" :src="p.url" :alt="p.name" @click="showImagePreview([p.url])" />
      <div v-else class="doc">{{ p.name }}</div>
      <div v-if="!p.id" class="mask"><van-loading size="20" color="#fff" /></div>
      <button v-else type="button" class="x" :aria-label="`去掉 ${p.name}`" @click="drop(p.key)"><van-icon name="cross" /></button>
    </div>
    <label class="cell add">
      <van-icon name="photograph" size="26" />
      <span>{{ label }}</span>
      <input type="file" :accept="photoOnly ? 'image/*' : 'image/*,application/pdf'" multiple hidden @change="pick" />
    </label>
  </div>
</template>

<style scoped>
.picker-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.cell {
  position: relative;
  width: 84px;
  height: 84px;
  border-radius: 8px;
  overflow: hidden;
  background: #f3f4f6;
}
.cell img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.doc {
  padding: 8px;
  font-size: 12px;
  word-break: break-all;
}
.mask {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgb(0 0 0 / 45%);
}
.x {
  position: absolute;
  top: 0;
  right: 0;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 0 0 0 8px;
  background: rgb(0 0 0 / 55%);
  color: #fff;
}
.add {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: 1px dashed #93c5fd;
  background: #f5faff;
  color: var(--xh-primary);
  font-size: 13px;
  cursor: pointer;
}
</style>
