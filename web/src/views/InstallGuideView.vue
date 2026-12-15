<script setup lang="ts">
import { ref } from 'vue';
import { showToast } from 'vant';
import PageHeader from '../components/PageHeader.vue';
import { isWeChat } from '../format';
import { session } from '../session';

const inWeChat = isWeChat();
const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
const tab = ref(isIOS ? 0 : 1);
const link = window.location.origin;

async function copyLink() {
  try {
    await navigator.clipboard.writeText(link);
    showToast({ message: '网址已复制', type: 'success' });
  } catch {
    showToast('复制没成功，请长按网址手动复制');
  }
}
</script>

<template>
  <div class="page">
    <PageHeader :title="'添加到手机桌面'" :back="session.me ? '/mine' : '/login'" />

    <div class="card intro">
      添加到桌面后，桌面上会出现一个「采购」图标，点它就能直接打开系统，像个小程序一样，不用每次都去微信里找。
    </div>

    <div class="card link-card">
      <div class="muted">系统网址</div>
      <div class="link">{{ link }}</div>
      <van-button size="small" round plain type="primary" @click="copyLink">复制网址</van-button>
    </div>

    <van-tabs v-model:active="tab" class="tabs">
      <van-tab title="苹果手机">
        <ol class="steps">
          <li v-if="inWeChat">
            <b>先离开微信：</b>点右上角「<b>···</b>」，选「<b>在默认浏览器中打开</b>」（有的版本叫「在 Safari 中打开」）。
            <div class="note">微信里不能直接添加到桌面。默认浏览器必须是 Safari；如果不是，就复制上面的网址，粘贴到 Safari 里打开。</div>
          </li>
          <li>在 <b>Safari</b> 里打开系统后，点屏幕下方的<b>分享按钮</b>（一个方框，里面有向上的箭头）。
            <div class="note">看不到分享按钮时，先点右下角的「···」，再点「分享」。</div>
          </li>
          <li>在弹出的菜单里往下滑，点「<b>添加到主屏幕</b>」。</li>
          <li>点右上角的「<b>添加</b>」。回到桌面就能看到「采购」图标了。</li>
        </ol>
      </van-tab>
      <van-tab title="安卓 / 华为 / 小米">
        <ol class="steps">
          <li v-if="inWeChat">
            <b>先离开微信：</b>点右上角「<b>···</b>」，选「<b>在浏览器打开</b>」。
            <div class="note">微信里不能直接添加到桌面。</div>
          </li>
          <li>在手机浏览器里打开系统后，点浏览器的<b>菜单</b>（屏幕下方或右上角，一般是「≡」或「⋮」）。</li>
          <li>找「<b>添加到桌面</b>」「<b>添加至主屏幕</b>」或「<b>安装应用</b>」，点它，再点「添加」。</li>
          <li>回到桌面就能看到「采购」图标了。</li>
        </ol>
        <div class="card note-card">
          <b>点了没反应、桌面上也没有图标？</b><br />
          打开手机「设置」→「应用」→ 找到你用的浏览器 →「权限」，把「<b>创建桌面快捷方式</b>」打开，再试一次。
        </div>
      </van-tab>
    </van-tabs>

    <div class="hint">登录一次后，30 天内从桌面图标打开都不用再输密码。</div>
  </div>
</template>

<style scoped>
.intro {
  line-height: 1.7;
  font-size: 15px;
}
.link-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: flex-start;
}
.link {
  font-size: 17px;
  font-weight: 600;
  word-break: break-all;
  user-select: all;
}
.tabs {
  margin-top: 8px;
}
.steps {
  margin: 12px;
  padding: 16px 16px 16px 36px;
  background: #fff;
  border-radius: 12px;
  line-height: 1.8;
  font-size: 15px;
}
.steps li + li {
  margin-top: 12px;
}
.note {
  margin-top: 4px;
  font-size: 13px;
  color: var(--xh-text-3);
  line-height: 1.6;
}
.note-card {
  background: var(--xh-warn-bg);
  font-size: 14px;
  line-height: 1.7;
}
</style>
