import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import { buildReport, groupBy, parseRange, rangeText, statExpenses, statOrders, sumJson, total, type Group } from './service.js';

/** 统计：总经理、管理员和财务能看和导出，采购员不能 */
export async function statsRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;
  const row = (g: Group) => ({ key: g.key, name: g.name, ...sumJson(g) });

  app.get('/', async (req) => {
    requireRole(req, 'gm', 'finance');
    const range = parseRange(req.query as Record<string, string | undefined>);
    const [orders, expenses] = await Promise.all([statOrders(db, range), statExpenses(db, range)]);
    return {
      total: sumJson(total(orders, expenses)),
      month: groupBy(orders, expenses, 'month').map(row),
      project: groupBy(orders, expenses, 'project').map(row),
      supplier: groupBy(orders, expenses, 'supplier').map(row),
    };
  });

  app.get('/export', async (req, reply) => {
    requireRole(req, 'gm', 'finance');
    const range = parseRange(req.query as Record<string, string | undefined>);
    const file = await buildReport(await statOrders(db, range), await statExpenses(db, range), range);
    return reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="stats.xlsx"; filename*=UTF-8''${encodeURIComponent(`采购统计 ${rangeText(range)}.xlsx`)}`)
      .send(file);
  });
}
