<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, errorMessage } from '../api';
import { hasRole, loadMe, session } from '../session';
import { comma } from '../money';
import type { TodoItem, Unreceived } from '../types';

const router = useRouter();
const todos = ref<TodoItem[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const error = ref('');

const isAdmin = computed(() => hasRole('admin'));
const canProjects = computed(() => hasRole('gm', 'buyer', 'finance', 'warehouse', 'pm'));
const canStats = computed(() => hasRole('gm', 'finance'));
const canUnreceived = computed(() => hasRole('gm', 'buyer', 'finance'));
const unreceived = ref<Unreceived | null>(null);
const canStocktake = computed(() => hasRole('gm', 'buyer', 'finance', 'warehouse'));
const canImport = computed(() => hasRole('buyer', 'admin'));

async function load() {
  error.value = '';
  try {
    // 顺便刷新自己的信息（管理员可能刚改了我的角色）
    const [r] = await Promise.all([api.get<{ items: TodoItem[] }>('/todos'), refreshing.value ? loadMe() : null]);
    todos.value = r.items;
    if (canUnreceived.value) unreceived.value = await api.get<Unreceived>('/orders/unreceived?limit=3');
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

onMounted(load);

const bigButtons = [
  { to: '/order/new', label: '我要采购', icon: 'add-o', color: '#1677ff' },
  { to: '/orders', label: '我的单据', icon: 'orders-o', color: '#16a34a' },
  { to: '/receive', label: '到货验收', icon: 'logistics', color: '#ea580c' },
];
</script>

<template>
  <div class="page with-tabbar">
    <van-pull-refresh v-model="refreshing" @refresh="load">
      <div class="hello">
        <div class="company">{{ session.company }} · 采购系统</div>
        <div class="name">你好，{{ session.me?.name }}</div>
        <div class="tags">
          <van-tag v-for="r in session.me?.roleLabels" :key="r" type="primary" plain>{{ r }}</van-tag>
          <van-tag v-if="!session.me?.roles.length" type="warning" plain>还没分配角色</van-tag>
        </div>
      </div>

      <div class="big-buttons">
        <button v-for="b in bigButtons" :key="b.to" class="big" type="button" @click="router.push(b.to)">
          <van-icon :name="b.icon" size="30" :color="b.color" />
          <span>{{ b.label }}</span>
        </button>
      </div>

      <div class="section-title">我的待办</div>
      <div v-if="loading" class="center-loading"><van-loading /></div>
      <van-cell-group v-else-if="error" inset>
        <van-cell :title="error" label="下拉可以刷新" />
      </van-cell-group>
      <van-cell-group v-else-if="todos.length" inset>
        <van-cell
          v-for="t in todos"
          :key="t.key"
          :title="t.title"
          :label="t.detail ?? undefined"
          is-link
          :to="t.link"
          :class="{ warn: t.level === 'warn' }"
        >
          <template #icon>
            <van-icon :name="t.level === 'warn' ? 'warning-o' : 'todo-list-o'" class="todo-icon" />
          </template>
        </van-cell>
      </van-cell-group>
      <van-cell-group v-else inset>
        <van-cell title="暂时没有待办" />
      </van-cell-group>

      <template v-if="canUnreceived && unreceived?.total">
        <div class="section-title">已付款未到货</div>
        <van-cell-group inset>
          <van-cell :title="`${comma(unreceived.amount)} 元`" :label="`共 ${unreceived.total} 张单，不含运费${unreceived.overdue ? `，${unreceived.overdue} 张过了预计到货日` : ''}`" value="查看全部" is-link to="/unreceived" class="sum" />
          <van-cell
            v-for="o in unreceived.items"
            :key="o.id"
            :title="o.summary"
            :label="`${o.supplier}\n${o.overdueDays ? `已过预计到货日 ${o.overdueDays} 天` : `预计 ${o.expectedOn} 到货`}`"
            :value="comma(o.amount)"
            is-link
            :to="`/o/${o.orderNo}`"
            class="unrec"
            :class="{ late: o.overdueDays }"
          />
        </van-cell-group>
      </template>

      <template v-if="canProjects">
        <div class="section-title">项目</div>
        <van-cell-group inset>
          <van-cell title="项目（用料清单、领用、采购单）" icon="location-o" is-link to="/projects" />
        </van-cell-group>
      </template>

      <div class="section-title">费用</div>
      <van-cell-group inset>
        <van-cell title="预支、垫付、应酬" icon="balance-o" is-link to="/expenses" />
      </van-cell-group>

      <div class="section-title">仓库</div>
      <van-cell-group inset>
        <van-cell title="库存（领用、退库）" icon="bag-o" is-link to="/stock" />
        <van-cell title="领用和退库的单据" icon="records-o" is-link to="/stock/requests" />
        <van-cell v-if="canStocktake" title="盘点" icon="completed-o" is-link to="/stocktakes" />
      </van-cell-group>

      <div class="section-title">资料</div>
      <van-cell-group inset>
        <van-cell v-if="canStats" title="统计报表" icon="bar-chart-o" is-link to="/stats" />
        <van-cell title="物资库（看历史价格）" icon="cluster-o" is-link to="/materials" />
        <van-cell title="供应商" icon="shop-o" is-link to="/suppliers" />
        <van-cell v-if="canImport" title="Excel 导入" icon="down" is-link to="/import" />
      </van-cell-group>

      <template v-if="isAdmin">
        <div class="section-title">管理</div>
        <van-cell-group inset>
          <van-cell title="员工管理" icon="friends-o" is-link to="/admin/users" />
          <van-cell title="邀请二维码" icon="qr" is-link to="/admin/invites" />
          <van-cell title="微信推送" icon="chat-o" is-link to="/admin/push" />
          <van-cell title="系统状态（备份、证书）" icon="shield-o" is-link to="/admin/system" />
        </van-cell-group>
      </template>
    </van-pull-refresh>
  </div>
</template>

<style scoped>
.hello {
  padding: 24px 16px 8px;
}
.company {
  font-size: 13px;
  color: var(--xh-text-3);
}
.name {
  margin: 6px 0 8px;
  font-size: 22px;
  font-weight: 600;
}
.big-buttons {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  padding: 12px;
}
.big {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 96px;
  border: 0;
  border-radius: 12px;
  background: #fff;
  font-size: 15px;
  color: var(--xh-text);
  font-family: inherit;
}
.big:active {
  background: #eef0f3;
}
.todo-icon {
  margin-right: 8px;
  font-size: 18px;
  line-height: inherit;
  color: var(--xh-primary);
}
.warn .todo-icon,
.warn :deep(.van-cell__title) {
  color: #d97706;
}
.sum :deep(.van-cell__title > span) {
  font-size: 18px;
  font-weight: 600;
}
.sum :deep(.van-cell__title),
.unrec :deep(.van-cell__title) {
  flex: 1;
}
.sum :deep(.van-cell__value),
.unrec :deep(.van-cell__value) {
  flex: none;
  margin-left: 12px;
  white-space: nowrap;
}
.unrec :deep(.van-cell__label) {
  white-space: pre-wrap;
}
.late :deep(.van-cell__label) {
  color: #d97706;
}
</style>
