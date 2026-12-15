import { createRouter, createWebHistory, type RouteLocationNormalized } from 'vue-router';
import { session, loadMe, hasRole } from './session';

declare module 'vue-router' {
  interface RouteMeta {
    /** 不登录也能看 */
    public?: boolean;
    /** 只有管理员能进 */
    admin?: boolean;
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
    { path: '/soon/:name', component: () => import('./views/SoonView.vue'), meta: { title: '即将上线' } },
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
