import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { requireRole } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import { badRequest, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { randomToken } from '../lib/tokens.js';

export const INVITE_DAYS = 7;

export async function adminInviteRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;

  app.get('/', async (req) => {
    requireRole(req, 'admin');
    const rows = await db
      .selectFrom('invite_codes as i')
      .innerJoin('users as c', 'c.id', 'i.created_by')
      .select([
        'i.id',
        'i.code',
        'i.created_at',
        'i.expires_at',
        'i.revoked_at',
        'c.name as creator',
        sql<number>`(select count(*) from users u where u.invite_id = i.id)`.as('used'),
      ])
      .orderBy('i.id', 'desc')
      .limit(30)
      .execute();
    const now = Date.now();
    return {
      invites: rows.map((r) => {
        const state = r.revoked_at ? 'revoked' : r.expires_at.getTime() <= now ? 'expired' : 'active';
        return {
          id: r.id,
          // 只有有效的邀请码才返回码本身，用来重新显示二维码
          code: state === 'active' ? r.code : null,
          state,
          stateLabel: { active: '有效', expired: '已过期', revoked: '已作废' }[state],
          createdAt: r.created_at,
          expiresAt: r.expires_at,
          creator: r.creator,
          used: Number(r.used),
        };
      }),
    };
  });

  app.post('/', async (req) => {
    const admin = requireRole(req, 'admin');
    const code = randomToken(16);
    const expiresAt = new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000);
    const r = await db
      .insertInto('invite_codes')
      .values({ code, created_by: admin.userId, expires_at: expiresAt })
      .executeTakeFirstOrThrow();
    const id = Number(r.insertId);
    await writeLog(db, { targetType: 'invite', targetId: id, action: 'create_invite', operatorId: admin.userId, ip: req.ip });
    return { id, code, expiresAt };
  });

  app.post<{ Params: { id: string } }>('/:id/revoke', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = Number(req.params.id);
    const inv = await db.selectFrom('invite_codes').select(['revoked_at']).where('id', '=', id).executeTakeFirst();
    if (!inv) throw notFound('找不到这个邀请码');
    if (inv.revoked_at) throw badRequest('这个邀请码已经作废了');
    await db
      .updateTable('invite_codes')
      .set({ revoked_at: new Date(), revoked_by: admin.userId })
      .where('id', '=', id)
      .execute();
    await writeLog(db, { targetType: 'invite', targetId: id, action: 'revoke_invite', operatorId: admin.userId, ip: req.ip });
    return { ok: true };
  });
}
