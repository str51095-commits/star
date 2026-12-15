import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import { notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';

export async function adminAlertRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;

  app.get('/', async (req) => {
    requireRole(req, 'admin');
    const open = await db
      .selectFrom('system_alerts')
      .selectAll()
      .where('resolved_at', 'is', null)
      .orderBy('id', 'desc')
      .execute();
    const resolved = await db
      .selectFrom('system_alerts')
      .selectAll()
      .where('resolved_at', 'is not', null)
      .orderBy('id', 'desc')
      .limit(20)
      .execute();
    const map = (a: (typeof open)[number]) => ({
      id: a.id,
      type: a.type,
      title: a.title,
      detail: a.detail,
      createdAt: a.created_at,
      lastSeenAt: a.last_seen_at,
      resolvedAt: a.resolved_at,
    });
    return { open: open.map(map), resolved: resolved.map(map) };
  });

  app.post<{ Params: { id: string } }>('/:id/resolve', async (req) => {
    const admin = requireRole(req, 'admin');
    const id = Number(req.params.id);
    const r = await db
      .updateTable('system_alerts')
      .set({ resolved_at: new Date(), resolved_by: admin.userId })
      .where('id', '=', id)
      .where('resolved_at', 'is', null)
      .executeTakeFirst();
    if (!Number(r.numUpdatedRows)) throw notFound('这条提醒已经处理过了');
    await writeLog(db, { targetType: 'alert', targetId: id, action: 'resolve_alert', operatorId: admin.userId, ip: req.ip });
    return { ok: true };
  });
}
