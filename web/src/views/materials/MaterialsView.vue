<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PageHeader from '../../components/PageHeader.vue';
import { api } from '../../api';
import { debounce, usePagedList } from '../../paged';
import type { MaterialRow } from '../../types';

const route = useRoute();
const router = useRouter();
const q = ref(String(route.query.q ?? ''));
const category = ref(String(route.query.category ?? ''));
const categories = ref<string[]>([]);

const list = usePagedList<MaterialRow>(() => `/materials?${new URLSearchParams({ q: q.value, category: category.value })}`);
const { items, total, loading, finished, error } = list;

function refresh() {
  // 记在网址里：看完一条返回时，搜索词还在
  void router.replace({ query: { ...(q.value && { q: q.value }), ...(category.value && { category: category.value }) } });
  void list.reload();
}
watch(q, debounce(refresh));
watch(category, refresh);

onMounted(async () => {
  void list.reload();
  try {
    categories.value = (await api.get<{ categories: string[] }>('/materials/categories')).categories;
  } catch {
    // 分类加载不出来不影响搜索
  }
});
</script>

<template>
  <div class="page">
    <PageHeader title="物资库" back="/">
      <template #right><router-link to="/materials/new" class="nav-link">新增</router-link></template>
    </PageHeader>
    <van-search v-model="q" placeholder="搜名称、规格、别名或拼音首字母" shape="round" />
    <div class="chips">
      <button type="button" class="chip" :class="{ on: !category }" @click="category = ''">全部</button>
      <button v-for="c in categories" :key="c" type="button" class="chip" :class="{ on: category === c }" @click="category = c">{{ c }}</button>
    </div>

    <van-empty v-if="error && !items.length" image="network" :description="error">
      <van-button round size="small" type="primary" @click="list.reload()">再试一次</van-button>
    </van-empty>
    <van-empty v-else-if="finished && !items.length" :description="q || category ? '没有找到，换个词试试' : '物资库还是空的'">
      <router-link to="/materials/new"><van-button round size="small" type="primary">新增物资</van-button></router-link>
    </van-empty>
    <template v-else>
      <div v-if="items.length" class="hint">共 {{ total }} 种</div>
      <van-list
        :loading="loading"
        :finished="finished"
        :error="!!error"
        :immediate-check="false"
        error-text="加载失败，点这里再试"
        @update:error="error = ''"
        @load="list.more()"
      >
        <van-cell-group v-if="items.length" inset>
          <van-cell v-for="m in items" :key="m.id" is-link center :to="`/materials/${m.id}`">
            <template #title>
              <div class="name">{{ m.name }}</div>
              <div class="spec">{{ m.spec || '没填规格' }}</div>
              <div v-if="m.stock !== '0'" class="small">库存 {{ m.stock }} {{ m.stockUnit }}</div>
            </template>
            <template #value>
              <template v-if="m.lastPrice">
                <div class="price">{{ m.lastPrice }}</div>
                <div class="small">元/{{ m.priceUnit }}</div>
              </template>
              <div v-else class="small">暂无价格</div>
            </template>
          </van-cell>
        </van-cell-group>
      </van-list>
    </template>
  </div>
</template>

<style scoped>
.name {
  font-size: 16px;
  font-weight: 500;
}
.spec {
  color: var(--xh-text-2);
  word-break: break-all;
}
.price {
  font-size: 16px;
  font-weight: 600;
  color: var(--xh-text);
}
.small {
  font-size: 12px;
  color: var(--xh-text-3);
}
:deep(.van-cell__title) {
  flex: 2.2;
}
</style>
