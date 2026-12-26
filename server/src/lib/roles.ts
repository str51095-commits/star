import type { Role } from '../db/schema.js';

export const ROLES: Role[] = ['gm', 'buyer', 'finance', 'warehouse', 'pm', 'admin'];

export const ROLE_LABELS: Record<Role, string> = {
  gm: '总经理',
  buyer: '采购员',
  finance: '财务',
  warehouse: '仓管',
  pm: '项目经理',
  admin: '管理员',
};

export function isRole(r: unknown): r is Role {
  return typeof r === 'string' && (ROLES as string[]).includes(r);
}
