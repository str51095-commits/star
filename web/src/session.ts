import { reactive } from 'vue';
import { api, ApiError } from './api';
import type { Me, MePayload, Role } from './types';

/** 当前登录的人。null 表示没登录。 */
export const session = reactive<{ me: Me | null; company: string; loaded: boolean }>({
  me: null,
  company: '宁夏星昊光电',
  loaded: false,
});

export function applyMe(p: MePayload) {
  session.me = p.user;
  session.company = p.company || session.company;
  session.loaded = true;
}

export function clearMe() {
  session.me = null;
  session.loaded = true;
}

/** 打开网页时问一次后端"我是谁"。 */
export async function loadMe(): Promise<Me | null> {
  try {
    // 没登录是正常情况，不要触发"跳回登录页"
    applyMe(await api.get<MePayload>('/auth/me', { quiet401: true }));
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) clearMe();
    else throw err;
  }
  return session.me;
}

/** 总经理和管理员权限完全一样（和后端 guards.ts 一致） */
const isTop = (r: Role) => r === 'gm' || r === 'admin';

export function hasRole(...roles: Role[]): boolean {
  const mine = session.me?.roles ?? [];
  return roles.some((r) => mine.includes(r)) || (roles.some(isTop) && mine.some(isTop));
}
