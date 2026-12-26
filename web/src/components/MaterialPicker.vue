<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { showToast } from 'vant';
import { api, errorMessage } from '../api';
import type { MaterialInfo } from '../drafts';
import { debounce, usePagedList } from '../paged';
import type { MaterialDetail, MaterialRow, StockRow } from '../types';
import MaterialEditView from '../views/materials/MaterialEditView.vue';

const show = defineModel<boolean>('show', { required: true });
/**
 * preset：从合同里读出来的内容，打开后直接新增或先搜这个名字
 * mode：order 采购，看价格和库存；issue 领用，只列仓库里有的；stock 退库和盘点，只看库存
 */
const props = defineProps<{ mode?: 'order' | 'issue' | 'stock'; frequent: MaterialRow[]; used: number[]; preset?: { create: boolean; name: string; spec: string; unit: string; stock: { unit: string; per: string } | null } | null }>();
const emit = defineEmits<{ pick: [m: MaterialInfo] }>();

const q = ref('');
const creating = ref(false);
/** 每次打开都换一张新表单，不留上一次填的内容 */
const opened = ref(0);
const list = usePagedList<MaterialRow | StockRow>(() => (props.mode === 'issue' ? `/stock?${new URLSearchParams({ q: q.value, filter: 'have' })}` : `/materials?${new URLSearchParams({ q: q.value })}`));
/** 领用时列的是库存，没有单价 */
const rows = computed(() => list.items.value.filter((m) => !('quantity' in m) || m.quantity !== '0').map((m): MaterialRow => ('quantity' in m ? { id: m.id, name: m.name, spec: m.spec, category: '', priceUnit: '', stockUnit: m.unit, unitsPerStock: '1', lastPrice: null, stock: m.quantity } : m)));
const simple = computed(() => props.mode === 'issue' || props.mode === 'stock');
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
  emit('pick', { id: m.id, name: m.name, spec: m.spec, priceUnit: m.priceUnit, stockUnit: m.stockUnit, unitsPerStock: m.unitsPerStock, stock: m.stock });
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
          <van-cell v-for="m in frequent" :key="`f${m.id}`" :title="m.name" :label="m.spec || '没填规格'" :value="m.stock === '0' ? '' : `库存 ${m.stock} ${m.stockUnit}`" clickable @click="pick(m)" />
          <div class="section-title">全部</div>
        </template>
        <van-list :loading="list.loading.value" :finished="list.finished.value" :immediate-check="false" @load="list.more()">
          <van-cell v-for="m in rows" :key="m.id" :title="m.name" :label="m.spec || '没填规格'" clickable @click="pick(m)">
            <template #value>
              <template v-if="simple">库存 {{ m.stock }} {{ m.stockUnit }}</template>
              <template v-else>
                {{ m.lastPrice ? `上次 ${m.lastPrice} 元/${m.priceUnit}` : '暂无价格' }}
                <div v-if="m.stock !== '0'" class="have">库存 {{ m.stock }} {{ m.stockUnit }}</div>
              </template>
            </template>
          </van-cell>
        </van-list>
        <van-empty v-if="!list.loading.value && !rows.length" image-size="80" :description="list.error.value || (mode === 'issue' ? '仓库里没有' : '没有找到')" />
      </div>
      <div v-if="mode !== 'issue'" class="picker-foot">
        <van-button block round plain type="primary" icon="plus" @click="creating = true">没有？新增一种物资</van-button>
      </div>
    </template>
  </van-popup>
</template>

<style scoped>
.have {
  color: #15803d;
}
</style>
