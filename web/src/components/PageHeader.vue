<script setup lang="ts">
import { useRouter } from 'vue-router';

const props = withDefaults(defineProps<{ title: string; back?: boolean | string }>(), { back: true });
const router = useRouter();

function goBack() {
  if (typeof props.back === 'string') {
    void router.replace(props.back);
  } else if (window.history.state?.back) {
    router.back();
  } else {
    void router.replace('/');
  }
}
</script>

<template>
  <van-nav-bar
    :title="title"
    :left-arrow="back !== false"
    :left-text="back !== false ? '返回' : ''"
    fixed
    placeholder
    safe-area-inset-top
    class="xh-nav"
    @click-left="back !== false && goBack()"
  >
    <template #right><slot name="right" /></template>
  </van-nav-bar>
</template>

<style>
.xh-nav.van-nav-bar--fixed {
  max-width: 720px;
  left: 50%;
  transform: translateX(-50%);
}
</style>
