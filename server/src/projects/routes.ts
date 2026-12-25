import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hasRole, requireRole, requireUser } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam } from '../lib/params.js';
import { cleanText, isDuplicate, supplierKey } from '../lib/text.js';
import { parse } from '../lib/validate.js';

/** 谁能添加项目、标记结束（B6） */
const MANAGERS = ['gm', 'buyer', 'admin'] as const;

export async function projectRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;

  /** 填单时只列进行中的；?all=1 连已结束的一起列 */
  app.get('/', async (req) => {
    const auth = requireUser(req);
    let q = db.selectFrom('projects').select(['id', 'name', 'status', 'is_stock', 'created_at', 'ended_at']);
    if ((req.query as { all?: string }).all !== '1') q = q.where('status', '=', 'active');
    const rows = await q.orderBy('status').orderBy('is_stock').orderBy('id', 'desc').execute();
    return {
      items: rows.map((r) => ({ id: r.id, name: r.name, status: r.status, isStock: !!r.is_stock, createdAt: r.created_at, endedAt: r.ended_at })),
      canManage: hasRole(auth, ...MANAGERS),
    };
  });

  app.post('/', async (req) => {
    const auth = requireRole(req, ...MANAGERS);
    const { name } = parse(
      z.object({
        name: z
          .string('请填写项目名称')
          .transform(cleanText)
          .pipe(z.string().min(1, '请填写项目名称').max(100, '项目名称最多 100 个字')),
      }),
      req.body,
    );
    try {
      const id = await db.transaction().execute(async (trx) => {
        const r = await trx.insertInto('projects').values({ name, name_key: supplierKey(name), created_by: auth.userId }).executeTakeFirstOrThrow();
        await writeLog(trx, { targetType: 'project', targetId: Number(r.insertId), action: 'create', operatorId: auth.userId, detail: { name }, ip: req.ip });
        return Number(r.insertId);
      });
      return { id };
    } catch (err) {
      if (isDuplicate(err)) throw conflict('已经有同名的项目了（可能标了"已结束"）');
      throw err;
    }
  });

  for (const [path, to] of [
    ['end', 'ended'],
    ['reopen', 'active'],
  ] as const) {
    app.post(`/:id/${path}`, async (req) => {
      const auth = requireRole(req, ...MANAGERS);
      const id = idParam(req);
      await db.transaction().execute(async (trx) => {
        const p = await trx.selectFrom('projects').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
        if (!p) throw notFound('找不到这个项目');
        if (p.is_stock) throw badRequest('"仓库备货"是固定项目，不能结束');
        if (p.status === to) return;
        const ended = to === 'ended';
        await trx
          .updateTable('projects')
          .set({ status: to, ended_by: ended ? auth.userId : null, ended_at: ended ? new Date() : null })
          .where('id', '=', id)
          .execute();
        await writeLog(trx, { targetType: 'project', targetId: id, action: path, operatorId: auth.userId, fromStatus: p.status, toStatus: to, ip: req.ip });
      });
      return { ok: true };
    });
  }
}
