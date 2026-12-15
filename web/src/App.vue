<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';

const route = useRoute();
const showTabbar = computed(() => route.meta.tabbar === true);
</script>

<template>
  <router-view />
  <van-tabbar v-if="showTabbar" route fixed placeholder safe-area-inset-bottom class="xh-tabbar">
    <van-tabbar-item replace to="/" icon="wap-home-o">首页</van-tabbar-item>
    <van-tabbar-item replace to="/mine" icon="user-o">我的</van-tabbar-item>
  </van-tabbar>
</template>

<style>
/* 电脑上底栏也跟内容一样宽 */
.xh-tabbar.van-tabbar--fixed {
  max-width: 720px;
  left: 50%;
  transform: translateX(-50%);
}
</style>
