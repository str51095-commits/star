import { createRouter, createWebHistory, type RouteLocationNormalized } from 'vue-router';
import { session, loadMe, hasRole } from './session';
import type { Role } from './types';

declare module 'vue-router' {
  interface RouteMeta {
    /** 不登录也能看 */
    public?: boolean;
    /** 只有总经理和管理员能进 */
    admin?: boolean;
    /** 有其中任一角色才能进 */
    roles?: Role[];
    /** 底部显示"首页 / 我的" */
    tabbar?: boolean;
    title?: string;
  }
}

const router = createRouter({
  history: createWebHistory(),
  scrollBehavior: (_to, _from, saved) => saved ?? { top: 0 },
  routes: [
    { path: '/login', component: () => import('./views/LoginView.vue'), meta: { public: true, title: '登录' } },
    { path: '/register', component: () => import('./views/RegisterView.vue'), meta: { public: true, title: '注册' } },
    {
      path: '/install-guide',
      component: () => import('./views/InstallGuideView.vue'),
      meta: { public: true, title: '添加到桌面' },
    },
    { path: '/', component: () => import('./views/HomeView.vue'), meta: { tabbar: true, title: '首页' } },
    { path: '/mine', component: () => import('./views/MineView.vue'), meta: { tabbar: true, title: '我的' } },
    { path: '/password', component: () => import('./views/PasswordView.vue'), meta: { title: '修改密码' } },
    { path: '/materials', component: () => import('./views/materials/MaterialsView.vue'), meta: { title: '物资库' } },
    { path: '/materials/new', component: () => import('./views/materials/MaterialEditView.vue'), meta: { title: '新增物资' } },
    { path: '/materials/:id(\\d+)', component: () => import('./views/materials/MaterialDetailView.vue'), meta: { title: '物资详情' } },
    {
      path: '/materials/:id(\\d+)/edit',
      component: () => import('./views/materials/MaterialEditView.vue'),
      meta: { title: '编辑物资', roles: ['buyer', 'warehouse', 'admin'] },
    },
    { path: '/suppliers', component: () => import('./views/suppliers/SuppliersView.vue'), meta: { title: '供应商' } },
    { path: '/suppliers/new', component: () => import('./views/suppliers/SupplierEditView.vue'), meta: { title: '新增供应商' } },
    { path: '/suppliers/:id(\\d+)', component: () => import('./views/suppliers/SupplierDetailView.vue'), meta: { title: '供应商详情' } },
    {
      path: '/suppliers/:id(\\d+)/edit',
      component: () => import('./views/suppliers/SupplierEditView.vue'),
      meta: { title: '编辑供应商', roles: ['buyer', 'admin'] },
    },
    {
      path: '/import',
      component: () => import('./views/ImportView.vue'),
      meta: { title: 'Excel 导入', roles: ['buyer', 'admin'] },
    },
    { path: '/order/new', component: () => import('./views/orders/OrderEditView.vue'), meta: { title: '我要采购' } },
    { path: '/orders', component: () => import('./views/orders/OrdersView.vue'), meta: { title: '我的单据' } },
    { path: '/orders/:id(\\d+)/edit', component: () => import('./views/orders/OrderEditView.vue'), meta: { title: '填写采购单' } },
    // 微信推送里的链接用这个，只带单号
    { path: '/orders/:id(\\d+)/pay', component: () => import('./views/orders/PayView.vue'), meta: { title: '登记付款', roles: ['finance'] } },
    { path: '/receive', component: () => import('./views/orders/ReceivingView.vue'), meta: { title: '到货验收' } },
    { path: '/orders/:id(\\d+)/receive', component: () => import('./views/orders/ReceiveView.vue'), meta: { title: '验收' } },
    { path: '/stock', component: () => import('./views/stock/StockView.vue'), meta: { title: '库存' } },
    { path: '/stock/new', component: () => import('./views/stock/StockRequestEditView.vue'), meta: { title: '领用和退库' } },
    { path: '/stock/requests', component: () => import('./views/stock/StockRequestsView.vue'), meta: { title: '领用和退库' } },
    { path: '/stock/requests/:id(\\d+)', component: () => import('./views/stock/StockRequestView.vue'), meta: { title: '领用和退库' } },
    { path: '/stock/ledger', component: () => import('./views/stock/StockLedgerView.vue'), meta: { title: '库存流水', roles: ['gm', 'buyer', 'finance', 'warehouse'] } },
    { path: '/stocktakes', component: () => import('./views/stock/StocktakesView.vue'), meta: { title: '盘点', roles: ['gm', 'buyer', 'finance', 'warehouse'] } },
    { path: '/stocktakes/:id(\\d+)', component: () => import('./views/stock/StocktakeView.vue'), meta: { title: '盘点单', roles: ['gm', 'buyer', 'finance', 'warehouse'] } },
    { path: '/expenses', component: () => import('./views/expenses/ExpensesView.vue'), meta: { title: '费用申请' } },
    { path: '/expenses/new', component: () => import('./views/expenses/ExpenseEditView.vue'), meta: { title: '费用申请' } },
    { path: '/expenses/:id(\\d+)', component: () => import('./views/expenses/ExpenseView.vue'), meta: { title: '费用单' } },
    { path: '/expenses/:id(\\d+)/edit', component: () => import('./views/expenses/ExpenseEditView.vue'), meta: { title: '修改费用单' } },
    { path: '/stats', component: () => import('./views/StatsView.vue'), meta: { title: '统计报表', roles: ['gm', 'finance'] } },
    { path: '/unreceived', component: () => import('./views/orders/UnreceivedView.vue'), meta: { title: '已付款未到货', roles: ['gm', 'buyer', 'finance'] } },
    { path: '/o/:no', component: () => import('./views/orders/OrderDetailView.vue'), meta: { title: '采购单' } },
    { path: '/approvals', component: () => import('./views/orders/ApprovalsView.vue'), meta: { title: '待审批', roles: ['gm'] } },
    { path: '/projects', component: () => import('./views/projects/ProjectsView.vue'), meta: { title: '项目', roles: ['gm', 'buyer', 'finance', 'warehouse', 'pm'] } },
    { path: '/projects/:id(\\d+)', component: () => import('./views/projects/ProjectView.vue'), meta: { title: '项目', roles: ['gm', 'buyer', 'finance', 'warehouse', 'pm'] } },
    { path: '/projects/:id(\\d+)/list', component: () => import('./views/projects/ProjectListEditView.vue'), meta: { title: '用料清单', roles: ['gm', 'pm'] } },
    {
      path: '/admin/users',
      component: () => import('./views/admin/UsersView.vue'),
      meta: { admin: true, title: '员工管理' },
    },
    {
      path: '/admin/users/:id',
      component: () => import('./views/admin/UserDetailView.vue'),
      meta: { admin: true, title: '员工详情' },
    },
    {
      path: '/admin/invites',
      component: () => import('./views/admin/InvitesView.vue'),
      meta: { admin: true, title: '邀请二维码' },
    },
    {
      path: '/admin/push',
      component: () => import('./views/admin/PushView.vue'),
      meta: { admin: true, title: '微信推送' },
    },
    {
      path: '/admin/system',
      component: () => import('./views/admin/SystemView.vue'),
      meta: { admin: true, title: '系统状态' },
    },
    { path: '/:pathMatch(.*)*', component: () => import('./views/NotFoundView.vue'), meta: { public: true, title: '找不到页面' } },
  ],
});

function loginRedirect(to: RouteLocationNormalized) {
  return to.fullPath === '/' ? { path: '/login' } : { path: '/login', query: { redirect: to.fullPath } };
}

router.beforeEach(async (to) => {
  if (!session.loaded) {
    try {
      await loadMe();
    } catch {
      // 网络问题：先让页面打开，后面的请求会再提示
      session.loaded = true;
    }
  }
  const me = session.me;
  if (to.meta.public) {
    if (me && to.path === '/login') return { path: '/' };
    return true;
  }
  if (!me) return loginRedirect(to);
  if (me.mustChangePassword && to.path !== '/password') return { path: '/password' };
  if (to.meta.admin && !hasRole('admin')) return { path: '/' };
  if (to.meta.roles && !hasRole(...to.meta.roles)) return { path: '/' };
  return true;
});

router.afterEach((to) => {
  document.title = to.meta.title ? `${to.meta.title} · 采购系统` : '采购系统';
});

// 系统更新后，旧页面要加载的文件已经换了名字：自动刷新一次拿到新版本
router.onError((err, to) => {
  const msg = err instanceof Error ? err.message : String(err);
  if (/dynamically imported module|Importing a module script failed|Failed to fetch/i.test(msg)) {
    const key = 'xh-reload-at';
    const last = Number(sessionStorage.getItem(key) ?? 0);
    if (Date.now() - last > 10000) {
      sessionStorage.setItem(key, String(Date.now()));
      window.location.assign(to.fullPath);
    }
  }
});

/** 后端说"没登录"（比如在别处被退出了）时，回到登录页 */
export function goLogin() {
  const cur = router.currentRoute.value;
  if (cur.meta.public) return;
  void router.replace(loginRedirect(cur));
}

export default router;
