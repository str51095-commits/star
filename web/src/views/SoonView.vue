<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import PageHeader from '../components/PageHeader.vue';

const route = useRoute();
const names: Record<string, string> = { purchase: '我要采购', orders: '我的单据', receive: '到货验收' };
const title = computed(() => names[String(route.params.name)] ?? '即将上线');
</script>

<template>
  <div class="page">
    <PageHeader :title="title" />
    <van-empty image="search" :description="`「${title}」还在开发中，测试通过第一个模块后会按顺序做出来。`" />
  </div>
</template>
