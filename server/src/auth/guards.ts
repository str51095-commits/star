import type { FastifyRequest } from 'fastify';
import type { Role } from '../db/schema.js';
import { forbidden, unauthorized } from '../lib/errors.js';
import type { AuthInfo } from './session.js';

/**
 * 要求已登录。管理员重置过密码的人，必须先改密码才能做别的事
 * （只有查看自己、改密码、退出这几个接口传 allowMustChange）。
 */
export function requireUser(req: FastifyRequest, opts: { allowMustChange?: boolean } = {}): AuthInfo {
  const auth = req.auth;
  if (!auth) throw unauthorized();
  if (auth.mustChangePassword && !opts.allowMustChange) {
    throw forbidden('请先修改密码');
  }
  return auth;
}

/** 总经理和管理员权限完全一样：能做其中一个能做的事，另一个就也能做 */
const TOP: Role[] = ['gm', 'admin'];
const isTop = (r: Role) => TOP.includes(r);

export function hasRole(auth: AuthInfo, ...roles: Role[]): boolean {
  return roles.some((r) => auth.roles.includes(r)) || (roles.some(isTop) && auth.roles.some(isTop));
}

/** 要求有其中任一角色。 */
export function requireRole(req: FastifyRequest, ...roles: Role[]): AuthInfo {
  const auth = requireUser(req);
  if (!hasRole(auth, ...roles)) throw forbidden();
  return auth;
}

/** 是不是该我办的：自己提交的，或者提交人已经停用、由总经理和管理员接手 */
export const owns = (auth: AuthInfo, userId: number) => userId === auth.userId || auth.takeover.includes(userId);
