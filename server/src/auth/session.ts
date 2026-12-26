import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { Database, Role } from '../db/schema.js';
import { randomToken, sha256 } from '../lib/tokens.js';

export const SESSION_COOKIE = 'xh_sid';
export const SESSION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 最后活动时间最多每小时更新一次，免得每个请求都写数据库 */
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

export interface AuthInfo {
  userId: number;
  sessionId: number;
  name: string;
  phone: string;
  roles: Role[];
  /** 我当项目经理的项目；没有项目经理岗位的是空的 */
  managed: number[];
  /** 已经停用的员工：他们没办完的事由总经理和管理员接手；其他人是空的 */
  takeover: number[];
  mustChangePassword: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthInfo | null;
  }
}

export async function createSession(db: Kysely<Database>, userId: number, req: FastifyRequest): Promise<string> {
  const token = randomToken(32);
  const now = new Date();
  await db
    .insertInto('sessions')
    .values({
      user_id: userId,
      token_hash: sha256(token),
      user_agent: String(req.headers['user-agent'] ?? '').slice(0, 255) || null,
      ip: req.ip ?? null,
      last_active_at: now,
      expires_at: new Date(now.getTime() + SESSION_DAYS * DAY_MS),
    })
    .execute();
  return token;
}

export function setSessionCookie(reply: FastifyReply, token: string, secure: boolean): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    secure,
    sameSite: 'lax',
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
}

export function clearSessionCookie(reply: FastifyReply, secure: boolean): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, secure, sameSite: 'lax' });
}

export async function activeRoles(db: Kysely<Database>, userId: number): Promise<Role[]> {
  const rows = await db
    .selectFrom('user_roles')
    .select('role')
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .execute();
  const order: Role[] = ['admin', 'gm', 'buyer', 'finance', 'warehouse', 'pm'];
  return rows.map((r) => r.role).sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

/** 根据 Cookie 里的凭证找到登录的人。员工被停用、凭证过期或被收回时返回 null。 */
export async function loadAuth(db: Kysely<Database>, token: string | undefined): Promise<AuthInfo | null> {
  if (!token || token.length > 100) return null;
  const row = await db
    .selectFrom('sessions as s')
    .innerJoin('users as u', 'u.id', 's.user_id')
    .select([
      's.id as session_id',
      's.last_active_at',
      's.expires_at',
      's.revoked_at',
      'u.id as user_id',
      'u.name',
      'u.phone',
      'u.status',
      'u.must_change_password',
    ])
    .where('s.token_hash', '=', sha256(token))
    .executeTakeFirst();
  if (!row || row.revoked_at || row.status !== 'active') return null;
  const now = new Date();
  if (row.expires_at.getTime() <= now.getTime()) return null;
  if (now.getTime() - row.last_active_at.getTime() > TOUCH_INTERVAL_MS) {
    await db
      .updateTable('sessions')
      .set({ last_active_at: now, expires_at: new Date(now.getTime() + SESSION_DAYS * DAY_MS) })
      .where('id', '=', row.session_id)
      .execute();
  }
  const roles = await activeRoles(db, row.user_id);
  const managed = roles.includes('pm') ? await db.selectFrom('projects').select('id').where('manager_id', '=', row.user_id).execute() : [];
  const gone = roles.includes('gm') || roles.includes('admin') ? await db.selectFrom('users').select('id').where('status', '=', 'disabled').execute() : [];
  return {
    userId: row.user_id,
    sessionId: row.session_id,
    name: row.name,
    phone: row.phone,
    roles,
    managed: managed.map((p) => p.id),
    takeover: gone.map((u) => u.id),
    mustChangePassword: row.must_change_password === 1,
  };
}

/** 让某个员工的登录设备全部退出（可以保留当前这一台）。 */
export async function revokeUserSessions(
  db: Kysely<Database>,
  userId: number,
  reason: string,
  exceptSessionId?: number,
): Promise<number> {
  let q = db
    .updateTable('sessions')
    .set({ revoked_at: new Date(), revoke_reason: reason })
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null);
  if (exceptSessionId !== undefined) q = q.where('id', '!=', exceptSessionId);
  const r = await q.executeTakeFirst();
  return Number(r.numUpdatedRows ?? 0);
}
