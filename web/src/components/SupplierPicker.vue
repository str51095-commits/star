<script setup lang="ts">
import { ref, watch } from 'vue';
import { showToast } from 'vant';
import { api, errorMessage } from '../api';
import { supplierTag } from '../format';
import { debounce, usePagedList } from '../paged';
import type { OrderForm, SupplierDetail, SupplierRow } from '../types';
import SupplierEditView from '../views/suppliers/SupplierEditView.vue';

type Picked = Pick<SupplierRow, 'id' | 'name' | 'status'>;
const show = defineModel<boolean>('show', { required: true });
/** preset：从合同里读出来的内容，打开后直接新增或先搜这个名字 */
const props = defineProps<{ frequent: OrderForm['suppliers']; preset?: { create: boolean; name: string; contact: string; phone: string } | null }>();
const emit = defineEmits<{ pick: [s: Picked] }>();

const q = ref('');
const creating = ref(false);
/** 每次打开都换一张新表单，不留上一次填的内容 */
const opened = ref(0);
const list = usePagedList<SupplierRow>(() => `/suppliers?${new URLSearchParams({ q: q.value })}`);
watch(
  q,
  debounce(() => void list.reload()),
);
watch(show, (v) => {
  if (!v) return;
  opened.value++;
  creating.value = props.preset?.create ?? false;
  const first = props.preset?.name ?? '';
  if (q.value !== first) q.value = first;
  else void list.reload();
});

const blocked = (s: Picked) => s.status === 'paused' || s.status === 'blacklisted';
function pick(s: Picked) {
  if (blocked(s)) {
    showToast(s.status === 'paused' ? '这家供应商已暂停合作，不能选' : '这家供应商在黑名单里，不能选');
    return;
  }
  emit('pick', { id: s.id, name: s.name, status: s.status });
  show.value = false;
}
async function created(id: number) {
  try {
    pick((await api.get<SupplierDetail>(`/suppliers/${id}`)).supplier);
  } catch (err) {
    showToast(errorMessage(err));
  }
}
</script>

<template>
  <van-popup v-model:show="show" position="bottom" round closeable class="picker">
    <SupplierEditView v-if="creating" :key="opened" embedded :initial-name="q" :initial-contact="preset?.contact" :initial-phone="preset?.phone" @created="created" @close="creating = false" />
    <template v-else>
      <div class="sheet-title">选择供应商</div>
      <van-search v-model="q" placeholder="搜公司名称、主营物资或拼音首字母" shape="round" />
      <div class="picker-list">
        <template v-if="!q && frequent.length">
          <div class="section-title">常用</div>
          <van-cell v-for="s in frequent" :key="`f${s.id}`" :title="s.name" clickable @click="pick(s)" />
          <div class="section-title">全部</div>
        </template>
        <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
          <van-cell v-for="s in list.items.value" :key="s.id" :title="s.name" :label="s.mainProducts ?? undefined" clickable :class="{ off: blocked(s) }" @click="pick(s)">
            <template v-if="s.status !== 'normal'" #right-icon><van-tag :type="supplierTag[s.status]">{{ s.statusLabel }}</van-tag></template>
          </van-cell>
        </van-list>
        <van-empty v-if="!list.loading.value && !list.items.value.length" image-size="80" :description="list.error.value || '没有找到'" />
      </div>
      <div class="picker-foot">
        <van-button block round plain type="primary" icon="plus" @click="creating = true">没有？新增一家供应商</van-button>
      </div>
    </template>
  </van-popup>
</template>

<style scoped>
.off {
  opacity: 0.5;
}
</style>
