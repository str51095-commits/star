import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import { buildReport, groupBy, parseRange, rangeText, statOrders, sumJson, total, type Group } from './service.js';

/** 统计：总经理、采购员、财务、管理员能看和导出 */
export async function statsRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;
  const row = (g: Group) => ({ key: g.key, name: g.name, ...sumJson(g) });

  app.get('/', async (req) => {
    requireRole(req, 'gm', 'buyer', 'finance');
    const orders = await statOrders(db, parseRange(req.query as Record<string, string | undefined>));
    return {
      total: sumJson(total(orders)),
      month: groupBy(orders, 'month').map(row),
      project: groupBy(orders, 'project').map(row),
      supplier: groupBy(orders, 'supplier').map(row),
    };
  });

  app.get('/export', async (req, reply) => {
    requireRole(req, 'gm', 'buyer', 'finance');
    const range = parseRange(req.query as Record<string, string | undefined>);
    const file = await buildReport(await statOrders(db, range), range);
    return reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="stats.xlsx"; filename*=UTF-8''${encodeURIComponent(`采购统计 ${rangeText(range)}.xlsx`)}`)
      .send(file);
  });
}
