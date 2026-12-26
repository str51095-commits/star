import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { DB } from '../db/index.js';
import { AppError, badRequest, conflict } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { checkPasswordRule, dummyVerify, hashPassword, verifyPassword } from '../lib/password.js';
import { isValidPhone, normalizePhone } from '../lib/phone.js';
import { ROLE_LABELS } from '../lib/roles.js';
import { getSetting } from '../lib/settings.js';
import { parse } from '../lib/validate.js';
import { requireUser } from './guards.js';
import {
  clearSessionCookie,
  createSession,
  loadAuth,
  revokeUserSessions,
  setSessionCookie,
  type AuthInfo,
} from './session.js';

export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;

const loginSchema = z.object({
  phone: z.string('请填写手机号').min(1, '请填写手机号'),
  password: z.string('请填写密码').min(1, '请填写密码'),
});

/** 注册和管理员改姓名用同一条规则 */
export const personName = z.string('请填写姓名').trim().min(1, '请填写姓名').max(20, '姓名最多 20 个字');

const registerSchema = z.object({
  code: z.string('邀请码无效').min(1, '邀请码无效').max(64, '邀请码无效'),
  name: personName,
  phone: z.string('请填写手机号').min(1, '请填写手机号'),
  password: z.string('请设置密码'),
});

const changePasswordSchema = z.object({
  oldPassword: z.string('请填写原密码').min(1, '请填写原密码'),
  newPassword: z.string('请填写新密码'),
});

export function mePayload(auth: AuthInfo, company: string) {
  return {
    user: {
      id: auth.userId,
      name: auth.name,
      phone: auth.phone,
      roles: auth.roles,
      roleLabels: auth.roles.map((r) => ROLE_LABELS[r]),
      mustChangePassword: auth.mustChangePassword,
    },
    company,
  };
}

async function findValidInvite(db: DB, code: string) {
  const inv = await db.selectFrom('invite_codes').selectAll().where('code', '=', code).executeTakeFirst();
  if (!inv || inv.revoked_at || inv.expires_at.getTime() <= Date.now()) {
    throw badRequest('这个邀请二维码已经失效，请找管理员要一个新的');
  }
  return inv;
}

export async function authRoutes(app: FastifyInstance, opts: { db: DB; config: Config }) {
  const { db, config } = opts;
  const ip = (req: FastifyRequest) => req.ip ?? null;

  app.get('/me', async (req) => {
    const auth = requireUser(req, { allowMustChange: true });
    return mePayload(auth, await getSetting(db, 'company_name'));
  });

  app.post(
    '/login',
    { config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } },
    async (req, reply) => {
      const body = parse(loginSchema, req.body);
      const phone = normalizePhone(body.phone);
      const now = new Date();

      const user = await db.selectFrom('users').selectAll().where('phone', '=', phone).executeTakeFirst();
      if (!user) {
        await dummyVerify(body.password);
        throw badRequest('手机号或密码错误');
      }

      if (user.locked_until && user.locked_until.getTime() > now.getTime()) {
        const mins = Math.ceil((user.locked_until.getTime() - now.getTime()) / 60000);
        throw new AppError(423, `密码连续输错 ${MAX_FAILED_LOGINS} 次，账号已锁定，请 ${mins} 分钟后再试`);
      }

      const ok = await verifyPassword(body.password, user.password_hash);
      if (!ok) {
        // 在事务里加一，避免同时几次输错只记成一次
        const result = await db.transaction().execute(async (trx) => {
          const cur = await trx
            .selectFrom('users')
            .select(['failed_login_count', 'locked_until'])
            .where('id', '=', user.id)
            .forUpdate()
            .executeTakeFirstOrThrow();
          // 上一次锁定已经过期：从 0 重新数
          const base = cur.locked_until && cur.locked_until.getTime() <= now.getTime() ? 0 : cur.failed_login_count;
          const count = base + 1;
          if (count >= MAX_FAILED_LOGINS) {
            await trx
              .updateTable('users')
              .set({ failed_login_count: 0, locked_until: new Date(now.getTime() + LOCK_MINUTES * 60000) })
              .where('id', '=', user.id)
              .execute();
            await writeLog(trx, {
              targetType: 'user',
              targetId: user.id,
              action: 'login_locked',
              operatorId: user.id,
              ip: ip(req),
            });
            return { locked: true, left: 0 };
          }
          await trx
            .updateTable('users')
            .set({ failed_login_count: count, locked_until: null })
            .where('id', '=', user.id)
            .execute();
          await writeLog(trx, {
            targetType: 'user',
            targetId: user.id,
            action: 'login_failed',
            operatorId: user.id,
            ip: ip(req),
          });
          return { locked: false, left: MAX_FAILED_LOGINS - count };
        });
        if (result.locked) {
          throw new AppError(423, `密码连续输错 ${MAX_FAILED_LOGINS} 次，账号已锁定 ${LOCK_MINUTES} 分钟`);
        }
        throw badRequest(`手机号或密码错误（再输错 ${result.left} 次将锁定 ${LOCK_MINUTES} 分钟）`);
      }

      if (user.failed_login_count !== 0 || user.locked_until) {
        await db
          .updateTable('users')
          .set({ failed_login_count: 0, locked_until: null })
          .where('id', '=', user.id)
          .execute();
      }

      if (user.status === 'pending') throw new AppError(403, '你的注册还在等待管理员审核，通过后就能登录');
      if (user.status === 'rejected') throw new AppError(403, '你的注册没有通过，请联系管理员');
      if (user.status === 'disabled') throw new AppError(403, '账号已停用，请联系管理员');

      const token = await createSession(db, user.id, req);
      setSessionCookie(reply, token, config.cookieSecure);
      await writeLog(db, { targetType: 'user', targetId: user.id, action: 'login', operatorId: user.id, ip: ip(req) });

      const auth = await loadAuth(db, token);
      if (!auth) throw new AppError(500, '登录失败，请重试');
      return mePayload(auth, await getSetting(db, 'company_name'));
    },
  );

  app.post('/logout', async (req, reply) => {
    if (req.auth) {
      await db
        .updateTable('sessions')
        .set({ revoked_at: new Date(), revoke_reason: 'logout' })
        .where('id', '=', req.auth.sessionId)
        .where('revoked_at', 'is', null)
        .execute();
      await writeLog(db, {
        targetType: 'user',
        targetId: req.auth.userId,
        action: 'logout',
        operatorId: req.auth.userId,
        ip: ip(req),
      });
    }
    clearSessionCookie(reply, config.cookieSecure);
    return { ok: true };
  });

  app.post('/password', async (req) => {
    const auth = requireUser(req, { allowMustChange: true });
    const body = parse(changePasswordSchema, req.body);
    const user = await db
      .selectFrom('users')
      .select(['password_hash'])
      .where('id', '=', auth.userId)
      .executeTakeFirstOrThrow();
    if (!(await verifyPassword(body.oldPassword, user.password_hash))) {
      throw badRequest(auth.mustChangePassword ? '临时密码不对' : '原密码不对');
    }
    const ruleError = checkPasswordRule(body.newPassword);
    if (ruleError) throw badRequest(ruleError);
    if (body.newPassword === body.oldPassword) throw badRequest('新密码不能和原密码一样');

    const now = new Date();
    await db
      .updateTable('users')
      .set({
        password_hash: await hashPassword(body.newPassword),
        must_change_password: 0,
        password_changed_at: now,
      })
      .where('id', '=', auth.userId)
      .execute();
    // 其他设备全部退出，当前这台保持登录
    const loggedOut = await revokeUserSessions(db, auth.userId, 'password_changed', auth.sessionId);
    await writeLog(db, {
      targetType: 'user',
      targetId: auth.userId,
      action: 'change_password',
      operatorId: auth.userId,
      detail: { otherDevicesLoggedOut: loggedOut },
      ip: ip(req),
    });
    return { ok: true, otherDevicesLoggedOut: loggedOut };
  });

  app.get<{ Params: { code: string } }>('/invite/:code', async (req) => {
    const inv = await findValidInvite(db, String(req.params.code ?? '').slice(0, 64));
    return { company: await getSetting(db, 'company_name'), expiresAt: inv.expires_at };
  });

  app.post(
    '/register',
    { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } },
    async (req) => {
      const body = parse(registerSchema, req.body);
      const inv = await findValidInvite(db, body.code);
      const phone = normalizePhone(body.phone);
      if (!isValidPhone(phone)) throw badRequest('手机号格式不对，请填 11 位手机号');
      const ruleError = checkPasswordRule(body.password);
      if (ruleError) throw badRequest(ruleError);

      const exists = await db.selectFrom('users').select('id').where('phone', '=', phone).executeTakeFirst();
      if (exists) throw conflict('这个手机号已经注册过了。通过审核后直接登录就行；忘记密码请找管理员');

      const passwordHash = await hashPassword(body.password);
      try {
        const r = await db
          .insertInto('users')
          .values({
            name: body.name,
            phone,
            password_hash: passwordHash,
            status: 'pending',
            invite_id: inv.id,
            password_changed_at: new Date(),
          })
          .executeTakeFirstOrThrow();
        await writeLog(db, {
          targetType: 'user',
          targetId: Number(r.insertId),
          action: 'register',
          toStatus: 'pending',
          detail: { inviteId: inv.id },
          ip: ip(req),
        });
      } catch (err) {
        if (err instanceof Error && /Duplicate entry/.test(err.message)) {
          throw conflict('这个手机号已经注册过了');
        }
        throw err;
      }
      return { ok: true };
    },
  );
}
