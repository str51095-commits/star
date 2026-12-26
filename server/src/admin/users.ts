import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { requireRole } from '../auth/guards.js';
import { personName } from '../auth/routes.js';
import { activeRoles, revokeUserSessions } from '../auth/session.js';
import type { DB } from '../db/index.js';
import { enqueueTest } from '../notify/messages.js';
import type { Database, Role, UserStatus } from '../db/schema.js';
import { badRequest, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { hashPassword } from '../lib/password.js';
import { ROLE_LABELS, ROLES } from '../lib/roles.js';
import { tempPassword } from '../lib/tokens.js';
import { parse } from '../lib/validate.js';
import { unfinishedOf } from './unfinished.js';

const STATUS_LABELS: Record<UserStatus, string> = {
  pending: '待审核',
  active: '正常',
  disabled: '已停用',
  rejected: '已拒绝',
};

const ACTION_LABELS: Record<string, string> = {
  register: '扫码注册',
  approve: '审核通过',
  reject: '拒绝注册',
  rename: '修改姓名',
  set_roles: '修改角色',
  disable: '停用',
  enable: '恢复使用',
  reset_password: '管理员重置密码',
  change_password: '修改密码',
  login: '登录',
  login_failed: '密码输错',
  login_locked: '输错太多次被锁定',
  logout: '退出登录',
  init_admin: '部署时创建管理员',
  set_push: '修改微信推送设置',
  push_test: '发送测试消息',
  cli_reset_password: '在服务器上重置密码',
};

const rolesSchema = z.array(z.enum(ROLES as [Role, ...Role[]], '角色不正确')).max(ROLES.length, '角色不正确');
const reasonSchema = z.object({ reason: z.string().trim().max(200, '原因最多 200 个字').optional() });

function idParam(req: FastifyRequest): number {
  const id = Number((req.params as { id?: string }).id);
  if (!Number.isInteger(id) || id <= 0) throw notFound();
  return id;
}

/** 正常状态、并且有管理员角色的人数 */
async function countActiveAdmins(db: DB | Transaction<Database>): Promise<number> {
  const r = await db
    .selectFrom('user_roles as r')
    .innerJoin('users as u', 'u.id', 'r.user_id')
    .select(sql<number>`count(distinct u.id)`.as('n'))
    .where('r.role', '=', 'admin')
    .where('r.revoked_at', 'is', null)
    .where('u.status', '=', 'active')
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

/** 把某人的角色改成 roles：多的新增，少的标记取消（不删除）。 */
async function applyRoles(trx: Transaction<Database>, userId: number, roles: Role[], operatorId: number) {
  const current = await trx
    .selectFrom('user_roles')
    .select(['id', 'role'])
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .forUpdate()
    .execute();
  const want = new Set(roles);
  const have = new Set(current.map((r) => r.role));
  const now = new Date();
  const removed = current.filter((r) => !want.has(r.role));
  const added = [...want].filter((r) => !have.has(r));
  if (removed.length) {
    await trx
      .updateTable('user_roles')
      .set({ revoked_at: now, revoked_by: operatorId })
      .where(
        'id',
        'in',
        removed.map((r) => r.id),
      )
      .execute();
  }
  if (added.length) {
    await trx
      .insertInto('user_roles')
      .values(added.map((role) => ({ user_id: userId, role, granted_by: operatorId })))
      .execute();
  }
  return { added, removed: removed.map((r) => r.role) };
}

export async function adminUserRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;

  app.get('/', async (req) => {
    requireRole(req, 'admin');
    const status = String((req.query as { status?: string }).status ?? 'all');
    let q = db
      .selectFrom('users as u')
      .select([
        'u.id',
        'u.name',
        'u.phone',
        'u.status',
        'u.created_at',
        'u.locked_until',
        sql<Date | null>`(select max(s.last_active_at) from sessions s where s.user_id = u.id)`.as('last_active_at'),
        sql<string | null>`(select group_concat(r.role order by r.role) from user_roles r where r.user_id = u.id and r.revoked_at is null)`.as(
          'roles',
        ),
      ])
      .orderBy(sql`field(u.status, 'pending', 'active', 'disabled', 'rejected')`)
      .orderBy('u.created_at', 'desc');
    if (status !== 'all') q = q.where('u.status', '=', status as UserStatus);
    const rows = await q.execute();
    const now = Date.now();
    return {
      users: rows.map((r) => {
        const roles = (r.roles ? r.roles.split(',') : []) as Role[];
        return {
          id: r.id,
          name: r.name,
          phone: r.phone,
          status: r.status,
          statusLabel: STATUS_LABELS[r.status],
          roles,
          roleLabels: roles.map((x) => ROLE_LABELS[x]),
          locked: Boolean(r.locked_until && r.locked_until.getTime() > now),
          createdAt: r.created_at,
          lastActiveAt: r.last_active_at,
        };
      }),
    };
  });

  app.get('/:id', async (req) => {
    requireRole(req, 'admin');
    const id = idParam(req);
    const u = await db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
    if (!u) throw notFound('找不到这位员工');
    const roles = await activeRoles(db, id);
    const devices = await db
      .selectFrom('sessions')
      .select(['id', 'user_agent', 'ip', 'created_at', 'last_active_at'])
      .where('user_id', '=', id)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', new Date())
      .orderBy('last_active_at', 'desc')
      .execute();
    const logs = await db
      .selectFrom('operation_logs as l')
      .leftJoin('users as op', 'op.id', 'l.operator_id')
      .select(['l.id', 'l.action', 'l.detail', 'l.created_at', 'op.name as operator_name'])
      .where('l.target_type', '=', 'user')
      .where('l.target_id', '=', String(id))
      .orderBy('l.id', 'desc')
      .limit(50)
      .execute();
    const now = Date.now();
    return {
      user: {
        id: u.id,
        name: u.name,
        phone: u.phone,
        status: u.status,
        statusLabel: STATUS_LABELS[u.status],
        roles,
        roleLabels: roles.map((r) => ROLE_LABELS[r]),
        locked: Boolean(u.locked_until && u.locked_until.getTime() > now),
        lockedUntil: u.locked_until,
        mustChangePassword: u.must_change_password === 1,
        createdAt: u.created_at,
        approvedAt: u.approved_at,
        rejectReason: u.reject_reason,
        disabledAt: u.disabled_at,
        disableReason: u.disable_reason,
        pushMode: u.push_mode,
        // 只显示最后 4 位，够核对就行
        pushTokenTail: u.pushplus_to_token ? u.pushplus_to_token.slice(-4) : null,
      },
      /** 没办完的事：停用前要看，停用后由总经理和管理员接着办 */
      unfinished: (await unfinishedOf(db, [id])).map(({ userId: _, ...x }) => x),
      devices: devices.map((d) => ({
        id: d.id,
        userAgent: d.user_agent,
        ip: d.ip,
        createdAt: d.created_at,
        lastActiveAt: d.last_active_at,
      })),
      logs: logs.map((l) => ({
        id: l.id,
        action: l.action,
        actionLabel: ACTION_LABELS[l.action] ?? l.action,
        operator: l.operator_name,
        detail: l.detail,
        createdAt: l.created_at,
      })),
      roleOptions: ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r] })),
    };
  });

  app.post('/:id/approve', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = idParam(req);
    const body = parse(z.object({ roles: rolesSchema.optional() }), req.body);
    await db.transaction().execute(async (trx) => {
      const u = await trx.selectFrom('users').select(['status']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!u) throw notFound('找不到这位员工');
      if (u.status !== 'pending' && u.status !== 'rejected') throw badRequest('这位员工不在待审核状态');
      await trx
        .updateTable('users')
        .set({ status: 'active', approved_by: admin.userId, approved_at: new Date() })
        .where('id', '=', id)
        .execute();
      const changes = await applyRoles(trx, id, body.roles ?? [], admin.userId);
      await writeLog(trx, {
        targetType: 'user',
        targetId: id,
        action: 'approve',
        operatorId: admin.userId,
        fromStatus: u.status,
        toStatus: 'active',
        detail: { roles: changes.added },
        ip: req.ip,
      });
    });
    return { ok: true };
  });

  app.post('/:id/reject', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = idParam(req);
    const body = parse(reasonSchema, req.body);
    await db.transaction().execute(async (trx) => {
      const u = await trx.selectFrom('users').select(['status']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!u) throw notFound('找不到这位员工');
      if (u.status !== 'pending') throw badRequest('只有待审核的注册才能拒绝');
      await trx
        .updateTable('users')
        .set({
          status: 'rejected',
          rejected_by: admin.userId,
          rejected_at: new Date(),
          reject_reason: body.reason || null,
        })
        .where('id', '=', id)
        .execute();
      await writeLog(trx, {
        targetType: 'user',
        targetId: id,
        action: 'reject',
        operatorId: admin.userId,
        fromStatus: 'pending',
        toStatus: 'rejected',
        detail: body.reason ? { reason: body.reason } : null,
        ip: req.ip,
      });
    });
    return { ok: true };
  });

  /** 改姓名：单据按编号认人，以前的单据也跟着显示新名字，旧名字留在操作记录里 */
  app.put('/:id/name', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = idParam(req);
    const { name } = parse(z.object({ name: personName }), req.body);
    await db.transaction().execute(async (trx) => {
      const u = await trx.selectFrom('users').select('name').where('id', '=', id).forUpdate().executeTakeFirst();
      if (!u) throw notFound('找不到这位员工');
      if (u.name === name) return;
      await trx.updateTable('users').set({ name }).where('id', '=', id).execute();
      await writeLog(trx, { targetType: 'user', targetId: id, action: 'rename', operatorId: admin.userId, detail: { from: u.name, to: name }, ip: req.ip });
    });
    return { ok: true };
  });

  app.put('/:id/roles', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = idParam(req);
    const body = parse(z.object({ roles: rolesSchema }), req.body);
    await db.transaction().execute(async (trx) => {
      const u = await trx.selectFrom('users').select(['status']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!u) throw notFound('找不到这位员工');
      if (u.status === 'pending' || u.status === 'rejected') throw badRequest('请先审核通过，再分配角色');
      const changes = await applyRoles(trx, id, body.roles, admin.userId);
      if (changes.removed.includes('admin') && (await countActiveAdmins(trx)) === 0) {
        throw badRequest('至少要保留一个管理员');
      }
      if (changes.added.length || changes.removed.length) {
        await writeLog(trx, {
          targetType: 'user',
          targetId: id,
          action: 'set_roles',
          operatorId: admin.userId,
          detail: {
            added: changes.added.map((r) => ROLE_LABELS[r]),
            removed: changes.removed.map((r) => ROLE_LABELS[r]),
          },
          ip: req.ip,
        });
      }
    });
    return { ok: true };
  });

  /** 微信推送：不推送 / 推送账号本人 / 好友（填好友令牌） */
  app.put('/:id/push', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = idParam(req);
    const b = parse(
      z.object({
        mode: z.enum(['none', 'owner', 'friend'], '请选择推送方式'),
        token: z
          .string()
          .trim()
          .regex(/^[\w-]{8,100}$/, '好友令牌不对。它是一串字母和数字，请从 PushPlus 的好友列表里复制')
          .optional(),
      }),
      req.body,
    );
    await db.transaction().execute(async (trx) => {
      const u = await trx.selectFrom('users').select(['status', 'push_mode', 'pushplus_to_token']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!u) throw notFound('找不到这位员工');
      if (u.status !== 'active') throw badRequest('只有正常状态的员工才能设置推送');
      const token = b.mode === 'friend' ? (b.token ?? u.pushplus_to_token) : null;
      if (b.mode === 'friend' && !token) throw badRequest('请填写好友令牌');
      // 两个人填成一样的，消息就都发到同一个微信里了
      let same = trx.selectFrom('users').select('name').where('id', '!=', id).where('status', '=', 'active').where('push_mode', '=', b.mode);
      if (b.mode === 'friend') same = same.where('pushplus_to_token', '=', token);
      const other = b.mode === 'none' ? undefined : await same.executeTakeFirst();
      if (other) throw badRequest(b.mode === 'owner' ? `${other.name} 已经设成"推送账号本人"了，只能有一个人` : `这个好友令牌已经给 ${other.name} 用了`);
      if (u.push_mode === b.mode && u.pushplus_to_token === token) return;
      await trx.updateTable('users').set({ push_mode: b.mode, pushplus_to_token: token }).where('id', '=', id).execute();
      await writeLog(trx, { targetType: 'user', targetId: id, action: 'set_push', operatorId: admin.userId, detail: { mode: b.mode, tokenTail: token?.slice(-4) ?? null }, ip: req.ip });
    });
    return { ok: true };
  });

  app.post('/:id/push-test', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
    const admin = requireRole(req, 'admin');
    const id = idParam(req);
    const u = await db.selectFrom('users').select(['id', 'name', 'status', 'push_mode']).where('id', '=', id).executeTakeFirst();
    if (!u) throw notFound('找不到这位员工');
    if (u.status !== 'active' || u.push_mode === 'none') throw badRequest('请先设置并保存推送方式');
    const messageId = await enqueueTest(db, u, admin.userId);
    await writeLog(db, { targetType: 'user', targetId: id, action: 'push_test', operatorId: admin.userId, ip: req.ip });
    return { messageId };
  });

  app.post('/:id/disable', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = idParam(req);
    const body = parse(reasonSchema, req.body);
    if (id === admin.userId) throw badRequest('不能停用自己');
    await db.transaction().execute(async (trx) => {
      const u = await trx.selectFrom('users').select(['status']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!u) throw notFound('找不到这位员工');
      if (u.status !== 'active') throw badRequest('只有正常状态的员工才能停用');
      await trx
        .updateTable('users')
        .set({ status: 'disabled', disabled_by: admin.userId, disabled_at: new Date(), disable_reason: body.reason || null })
        .where('id', '=', id)
        .execute();
      if ((await countActiveAdmins(trx)) === 0) throw badRequest('至少要保留一个管理员');
      await writeLog(trx, {
        targetType: 'user',
        targetId: id,
        action: 'disable',
        operatorId: admin.userId,
        fromStatus: 'active',
        toStatus: 'disabled',
        detail: body.reason ? { reason: body.reason } : null,
        ip: req.ip,
      });
    });
    // 所有设备立即退出（登录检查时也会拦住停用的人）
    await revokeUserSessions(db, id, 'disabled');
    return { ok: true };
  });

  app.post('/:id/enable', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = idParam(req);
    await db.transaction().execute(async (trx) => {
      const u = await trx.selectFrom('users').select(['status']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!u) throw notFound('找不到这位员工');
      if (u.status !== 'disabled') throw badRequest('这位员工没有被停用');
      await trx.updateTable('users').set({ status: 'active' }).where('id', '=', id).execute();
      await writeLog(trx, {
        targetType: 'user',
        targetId: id,
        action: 'enable',
        operatorId: admin.userId,
        fromStatus: 'disabled',
        toStatus: 'active',
        ip: req.ip,
      });
    });
    return { ok: true };
  });

  app.post('/:id/reset-password', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = idParam(req);
    if (id === admin.userId) throw badRequest('自己的密码请在"我的 → 修改密码"里改');
    const u = await db.selectFrom('users').select(['status']).where('id', '=', id).executeTakeFirst();
    if (!u) throw notFound('找不到这位员工');
    if (u.status === 'pending' || u.status === 'rejected') throw badRequest('还没通过审核的员工不用重置密码');
    const pw = tempPassword();
    await db
      .updateTable('users')
      .set({
        password_hash: await hashPassword(pw),
        must_change_password: 1,
        failed_login_count: 0,
        locked_until: null,
        password_changed_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    const loggedOut = await revokeUserSessions(db, id, 'password_reset');
    // 临时密码只显示给管理员这一次，不写进记录
    await writeLog(db, {
      targetType: 'user',
      targetId: id,
      action: 'reset_password',
      operatorId: admin.userId,
      detail: { devicesLoggedOut: loggedOut },
      ip: req.ip,
    });
    return { tempPassword: pw };
  });
}
