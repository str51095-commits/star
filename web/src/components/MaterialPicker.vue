<script setup lang="ts">
import { ref, watch } from 'vue';
import { showToast } from 'vant';
import { api, errorMessage } from '../api';
import type { MaterialInfo } from '../drafts';
import { debounce, usePagedList } from '../paged';
import type { MaterialDetail, MaterialRow } from '../types';
import MaterialEditView from '../views/materials/MaterialEditView.vue';

const show = defineModel<boolean>('show', { required: true });
/** preset：从合同里读出来的内容，打开后直接新增或先搜这个名字 */
const props = defineProps<{ frequent: MaterialRow[]; used: number[]; preset?: { create: boolean; name: string; spec: string; unit: string; stock: { unit: string; per: string } | null } | null }>();
const emit = defineEmits<{ pick: [m: MaterialInfo] }>();

const q = ref('');
const creating = ref(false);
/** 每次打开都换一张新表单，不留上一次填的内容 */
const opened = ref(0);
const list = usePagedList<MaterialRow>(() => `/materials?${new URLSearchParams({ q: q.value })}`);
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

function pick(m: MaterialInfo) {
  if (props.used.includes(m.id)) {
    showToast('这种物资已经在单子里了，改数量就行');
    return;
  }
  emit('pick', { id: m.id, name: m.name, spec: m.spec, priceUnit: m.priceUnit, stockUnit: m.stockUnit, unitsPerStock: m.unitsPerStock });
  show.value = false;
}
async function created(id: number) {
  try {
    let r = await api.get<MaterialDetail>(`/materials/${id}`);
    if (r.mergedInto) r = await api.get<MaterialDetail>(`/materials/${r.mergedInto}`);
    pick(r.material);
  } catch (err) {
    showToast(errorMessage(err));
  }
}
</script>

<template>
  <van-popup v-model:show="show" position="bottom" round closeable class="picker">
    <MaterialEditView v-if="creating" :key="opened" embedded :initial-name="q" :initial-spec="preset?.spec" :initial-unit="preset?.unit" :initial-stock="preset?.stock" @created="created" @close="creating = false" />
    <template v-else>
      <div class="sheet-title">选择物资</div>
      <van-search v-model="q" placeholder="搜名称、规格、别名或拼音首字母" shape="round" />
      <div class="picker-list">
        <template v-if="!q && frequent.length">
          <div class="section-title">常用</div>
          <van-cell v-for="m in frequent" :key="`f${m.id}`" :title="m.name" :label="m.spec || '没填规格'" clickable @click="pick(m)" />
          <div class="section-title">全部</div>
        </template>
        <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
          <van-cell v-for="m in list.items.value" :key="m.id" :title="m.name" :label="m.spec || '没填规格'" clickable @click="pick(m)">
            <template #value>
              <template v-if="m.lastPrice">上次 {{ m.lastPrice }}<div>元/{{ m.priceUnit }}</div></template>
              <template v-else>暂无价格</template>
            </template>
          </van-cell>
        </van-list>
        <van-empty v-if="!list.loading.value && !list.items.value.length" image-size="80" :description="list.error.value || '没有找到'" />
      </div>
      <div class="picker-foot">
        <van-button block round plain type="primary" icon="plus" @click="creating = true">没有？新增一种物资</van-button>
      </div>
    </template>
  </van-popup>
</template>
