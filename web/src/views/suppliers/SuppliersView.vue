<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PageHeader from '../../components/PageHeader.vue';
import { debounce, usePagedList } from '../../paged';
import { supplierTag } from '../../format';
import type { SupplierRow } from '../../types';

const route = useRoute();
const router = useRouter();
const q = ref(String(route.query.q ?? ''));
const status = ref(String(route.query.status ?? ''));
const options = [
  { key: '', label: '全部' },
  { key: 'normal', label: '正常' },
  { key: 'new', label: '新供应商' },
  { key: 'paused', label: '暂停' },
  { key: 'blacklisted', label: '黑名单' },
];

const list = usePagedList<SupplierRow>(() => `/suppliers?${new URLSearchParams({ q: q.value, status: status.value })}`);
const { items, total, loading, finished, error } = list;
function refresh() {
  void router.replace({ query: { ...(q.value && { q: q.value }), ...(status.value && { status: status.value }) } });
  void list.reload();
}
watch(q, debounce(refresh));
watch(status, refresh);
onMounted(() => void list.reload());
</script>

<template>
  <div class="page">
    <PageHeader title="供应商" back="/">
      <template #right><router-link to="/suppliers/new" class="nav-link">新增</router-link></template>
    </PageHeader>
    <van-search v-model="q" placeholder="搜公司名称、主营物资或拼音首字母" shape="round" />
    <div class="chips">
      <button v-for="o in options" :key="o.key" type="button" class="chip" :class="{ on: status === o.key }" @click="status = o.key">{{ o.label }}</button>
    </div>

    <van-empty v-if="error && !items.length" image="network" :description="error">
      <van-button round size="small" type="primary" @click="list.reload()">再试一次</van-button>
    </van-empty>
    <van-empty v-else-if="finished && !items.length" :description="q || status ? '没有找到' : '还没有供应商'">
      <router-link to="/suppliers/new"><van-button round size="small" type="primary">新增供应商</van-button></router-link>
    </van-empty>
    <template v-else>
      <div v-if="items.length" class="hint">共 {{ total }} 家</div>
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
          <van-cell v-for="s in items" :key="s.id" is-link center :to="`/suppliers/${s.id}`">
            <template #title>
              <span class="name">{{ s.name }}</span>
              <van-tag v-if="s.status !== 'normal'" :type="supplierTag[s.status]" class="tag">{{ s.statusLabel }}</van-tag>
            </template>
            <template #label>
              <div v-if="s.contact || s.phone">{{ [s.contact, s.phone].filter(Boolean).join(' · ') }}</div>
              <div v-if="s.mainProducts">主营：{{ s.mainProducts }}</div>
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
  margin-right: 6px;
}
.tag {
  vertical-align: 1px;
}
</style>
