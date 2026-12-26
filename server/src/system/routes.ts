import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { takeoverTodos } from '../admin/unfinished.js';
import { hasRole, requireRole, requireUser } from '../auth/guards.js';
import { cosConfigured, type Config } from '../config.js';
import type { DB } from '../db/index.js';
import { addDays, daysUntil, todayCN } from '../lib/dates.js';
import { orderTodos } from '../orders/routes.js';
import { expenseTodos } from '../expenses/routes.js';
import { stockTodos } from '../stock/routes.js';
import { readCertInfo } from './cert.js';

export async function systemRoutes(app: FastifyInstance, opts: { db: DB; config: Config }) {
  const { db, config } = opts;

  app.get('/health', async () => {
    await sql`select 1`.execute(db);
    return { ok: true };
  });

  /** 我的待办。管理员的事项、单据、资质到期；后面的模块会陆续加。 */
  app.get('/todos', async (req) => {
    const auth = requireUser(req);
    const items: Array<{ key: string; title: string; detail?: string | null; link: string; level: 'normal' | 'warn' }> = [];
    if (hasRole(auth, 'admin')) {
      const pending = await db
        .selectFrom('users')
        .select(sql<number>`count(*)`.as('n'))
        .where('status', '=', 'pending')
        .executeTakeFirstOrThrow();
      if (Number(pending.n) > 0) {
        items.push({
          key: 'pending_users',
          title: `${pending.n} 人注册待审核`,
          link: '/admin/users?status=pending',
          level: 'normal',
        });
      }
      const alerts = await db
        .selectFrom('system_alerts')
        .select(['id', 'title', 'detail'])
        .where('resolved_at', 'is', null)
        .orderBy('id', 'desc')
        .execute();
      for (const a of alerts) {
        items.push({ key: `alert_${a.id}`, title: a.title, detail: a.detail, link: '/admin/system', level: 'warn' });
      }
    }
    items.push(...(await takeoverTodos(db, auth)), ...(await orderTodos(db, auth)), ...(await stockTodos(db, auth)), ...(await expenseTodos(db, auth)));
    // 供应商资质到期前 30 天提醒（已经暂停、拉黑的供应商不提醒）
    if (hasRole(auth, 'buyer', 'admin')) {
      const quals = await db
        .selectFrom('supplier_qualifications as q')
        .innerJoin('suppliers as s', 's.id', 'q.supplier_id')
        .select(['q.id', 'q.name', 'q.expires_on', 's.id as supplier_id', 's.name as supplier'])
        .where('q.voided_at', 'is', null)
        .where('q.expires_on', '<=', addDays(todayCN(), 30))
        .where('s.status', 'in', ['new', 'normal'])
        .orderBy('q.expires_on')
        .limit(20)
        .execute();
      for (const q of quals) {
        const left = daysUntil(q.expires_on!);
        items.push({
          key: `qual_${q.id}`,
          title: `资质${left < 0 ? '已过期' : left === 0 ? '今天到期' : `还有 ${left} 天到期`}：${q.name}`,
          detail: `${q.supplier}，到期日 ${q.expires_on}`,
          link: `/suppliers/${q.supplier_id}`,
          level: 'warn',
        });
      }
    }
    return { items };
  });

  /** 系统状态：备份和 HTTPS 证书（管理员看） */
  app.get('/admin/system', async (req) => {
    requireRole(req, 'admin');
    const last = await db.selectFrom('backup_runs').selectAll().orderBy('file_time', 'desc').limit(1).executeTakeFirst();
    const lastUploaded = await db
      .selectFrom('backup_runs')
      .select(['file_name', 'uploaded_at'])
      .where('status', '=', 'uploaded')
      .orderBy('file_time', 'desc')
      .limit(1)
      .executeTakeFirst();
    const cert = await readCertInfo(config.certFile);
    return {
      backup: {
        cosConfigured: cosConfigured(config.cos, 'backup'),
        last: last
          ? {
              fileName: last.file_name,
              fileTime: last.file_time,
              size: Number(last.file_size),
              status: last.status,
              statusLabel: { uploaded: '已上传到 COS', failed: '上传失败', local_only: '只在服务器本地' }[last.status],
              error: last.error,
            }
          : null,
        lastUploadedAt: lastUploaded?.uploaded_at ?? null,
      },
      cert,
    };
  });
}
