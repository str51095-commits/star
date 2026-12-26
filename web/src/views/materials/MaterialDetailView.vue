<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import PriceChart from '../../components/PriceChart.vue';
import { api, errorMessage } from '../../api';
import { debounce, usePagedList } from '../../paged';
import { hasRole } from '../../session';
import type { MaterialDetail, MaterialRow } from '../../types';

const route = useRoute();
const router = useRouter();
const id = computed(() => Number(route.params.id));
const data = ref<MaterialDetail | null>(null);
const loading = ref(true);
const error = ref('');
const supplierId = ref(0);
const m = computed(() => data.value?.material);
const isLow = computed(() => !!m.value && m.value.lowStock !== null && Number(m.value.stock) <= Number(m.value.lowStock));
const viewer = hasRole('gm', 'buyer', 'finance', 'warehouse');

async function load() {
  error.value = '';
  try {
    const r = await api.get<MaterialDetail>(`/materials/${id.value}${supplierId.value ? `?supplierId=${supplierId.value}` : ''}`);
    if (r.mergedInto) {
      showToast('这种物资已经合并，带你去保留的那一条');
      await router.replace(`/materials/${r.mergedInto}`);
      return;
    }
    data.value = r;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}
onMounted(load);
watch(supplierId, load);
watch(id, (v) => {
  if (!v) return;
  data.value = null;
  loading.value = true;
  if (supplierId.value) supplierId.value = 0;
  else void load();
});

// ---- 合并重复物资（管理员）----
const mergeOpen = ref(false);
const mq = ref('');
const picker = usePagedList<MaterialRow>(() => `/materials?${new URLSearchParams({ q: mq.value })}`);
const candidates = computed(() => picker.items.value.filter((x) => x.id !== id.value));
watch(
  mq,
  debounce(() => void picker.reload()),
);
function openMerge() {
  mergeOpen.value = true;
  mq.value = '';
  void picker.reload();
}
const full = (x: { name: string; spec: string }) => [x.name, x.spec].filter(Boolean).join(' ');
async function merge(into: MaterialRow) {
  try {
    await showConfirmDialog({
      title: '确定合并吗？',
      message: `"${full(m.value!)}"会并入"${full(into)}"，历史价格、库存和别名都归过去，以后只留"${full(into)}"。合并后不能撤销。`,
      confirmButtonText: '确定合并',
      confirmButtonColor: '#dc2626',
    });
  } catch {
    return;
  }
  try {
    const r = await api.post<{ id: number }>(`/materials/${id.value}/merge`, { intoId: into.id });
    mergeOpen.value = false;
    showToast({ message: '已合并', type: 'success' });
    await router.replace(`/materials/${r.id}`);
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 4000 });
  }
}
</script>

<template>
  <div class="page">
    <PageHeader title="物资详情" />
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="error || !data || !m" image="error" :description="error" />
    <template v-else>
      <div class="card">
        <div class="name">{{ m.name }}</div>
        <div class="spec">{{ m.spec || '没填规格' }}</div>
        <div class="stock" :class="{ low: isLow }">仓库还有 <b>{{ m.stock }}</b> {{ m.stockUnit }}<template v-if="isLow">（库存不多了）</template></div>
        <div class="go">
          <van-button v-if="m.stock !== '0'" size="small" round type="primary" :to="`/stock/new?type=issue&material=${m.id}`">领用</van-button>
          <van-button v-if="viewer" size="small" round plain type="primary" :to="`/stock/ledger?materialId=${m.id}`">库存流水</van-button>
        </div>
        <dl>
          <dt>分类</dt>
          <dd>{{ m.category }}</dd>
          <dt>计价单位</dt>
          <dd>元/{{ m.priceUnit }}</dd>
          <dt>库存单位</dt>
          <dd>
            {{ m.stockUnit }}<template v-if="m.stockUnit !== m.priceUnit">（1 {{ m.stockUnit }} = {{ m.unitsPerStock }} {{ m.priceUnit }}）</template>
          </dd>
          <template v-if="m.aliases.length">
            <dt>别名</dt>
            <dd>{{ m.aliases.join('、') }}</dd>
          </template>
          <template v-if="m.lowStock !== null">
            <dt>低库存线</dt>
            <dd>{{ m.lowStock }} {{ m.stockUnit }}</dd>
          </template>
        </dl>
      </div>

      <div class="section-title">历史采购价格（含税）</div>
      <van-empty v-if="!data.suppliers.length" image-size="80" description="暂无历史价格" />
      <template v-else>
        <div v-if="data.suppliers.length > 1" class="chips first">
          <button type="button" class="chip" :class="{ on: !supplierId }" @click="supplierId = 0">全部供应商</button>
          <button v-for="s in data.suppliers" :key="s.id" type="button" class="chip" :class="{ on: supplierId === s.id }" @click="supplierId = s.id">
            {{ s.name }}
          </button>
        </div>
        <div v-if="data.stats" class="card">
          <div class="stats">
            <div>
              <div class="muted">上次</div>
              <div class="num">{{ data.stats.last.unitPrice }}</div>
            </div>
            <div>
              <div class="muted">最低</div>
              <div class="num">{{ data.stats.min }}</div>
            </div>
            <div>
              <div class="muted">平均</div>
              <div class="num">{{ data.stats.avg }}</div>
            </div>
            <div>
              <div class="muted">次数</div>
              <div class="num">{{ data.stats.count }}</div>
            </div>
          </div>
          <PriceChart :points="data.prices" :unit="m.priceUnit" />
        </div>
        <van-cell-group inset>
          <van-cell v-for="p in data.prices" :key="p.key" center>
            <template #title>
              <router-link :to="`/suppliers/${p.supplierId}`" class="sup">{{ p.supplier }}</router-link>
            </template>
            <template #label>
              {{ p.date }}<template v-if="p.quantity"> · {{ p.quantity }} {{ m.priceUnit }}</template>
              <div v-if="p.project">{{ p.project }}</div>
            </template>
            <template #value>
              <span class="p">{{ p.unitPrice }}</span> 元/{{ m.priceUnit }}
            </template>
          </van-cell>
        </van-cell-group>
      </template>

      <div v-if="data.can.edit || data.can.merge" class="actions">
        <van-button v-if="data.can.edit" type="primary" block round :to="`/materials/${m.id}/edit`">编辑</van-button>
        <van-button v-if="data.can.merge" block round plain @click="openMerge">和别的重复了？合并</van-button>
      </div>
    </template>

    <van-popup v-model:show="mergeOpen" position="bottom" round closeable class="merge">
      <div class="merge-title">选择要保留的物资</div>
      <van-search v-model="mq" placeholder="搜名称、规格或拼音首字母" shape="round" />
      <div class="merge-list">
        <van-cell v-for="c in candidates" :key="c.id" :title="c.name" :label="c.spec || '没填规格'" :value="`元/${c.priceUnit}`" is-link @click="merge(c)" />
        <van-empty v-if="!picker.loading.value && !candidates.length" image-size="80" :description="picker.error.value || '没有找到别的物资'" />
        <div v-else-if="!picker.finished.value" class="hint">没列全的话，请输入几个字搜索</div>
      </div>
    </van-popup>
  </div>
</template>

<style scoped>
.name {
  font-size: 20px;
  font-weight: 600;
}
.spec {
  margin-top: 4px;
  font-size: 16px;
  color: var(--xh-text-2);
  word-break: break-all;
}
.stock {
  margin-top: 12px;
  font-size: 15px;
}
.stock b {
  font-size: 22px;
}
.stock.low {
  color: var(--xh-danger);
}
.go {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
.go .van-button {
  min-width: 84px;
}
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 8px 16px;
  margin: 14px 0 0;
  font-size: 14px;
}
dt {
  color: var(--xh-text-3);
}
dd {
  margin: 0;
  word-break: break-all;
}
.first {
  padding-top: 0;
}
.stats {
  display: grid;
  grid-template-columns: repeat(4, auto);
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 16px;
  font-size: 13px;
}
.num {
  margin-top: 2px;
  font-size: 18px;
  font-weight: 600;
}
.sup {
  color: var(--xh-text);
  text-decoration: none;
}
.p {
  font-size: 16px;
  font-weight: 600;
  color: var(--xh-text);
}
:deep(.van-cell__title) {
  flex: 1.8;
}
.merge {
  height: 80%;
  display: flex;
  flex-direction: column;
}
.merge-title {
  padding: 16px;
  font-size: 16px;
  font-weight: 600;
}
.merge-list {
  flex: 1;
  overflow-y: auto;
}
</style>
<style>
/* 电脑上弹出的面板也和页面一样宽 */
.van-popup--bottom {
  max-width: 720px;
  left: 0;
  right: 0;
  margin: 0 auto;
}
</style>
