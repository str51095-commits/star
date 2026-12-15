import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { hasRole, requireRole, requireUser } from '../auth/guards.js';
import { cosConfigured, type Config } from '../config.js';
import type { DB } from '../db/index.js';
import { readCertInfo } from './cert.js';

export async function systemRoutes(app: FastifyInstance, opts: { db: DB; config: Config }) {
  const { db, config } = opts;

  app.get('/health', async () => {
    await sql`select 1`.execute(db);
    return { ok: true };
  });

  /** 我的待办。第 1 个模块只有管理员的事项，后面的模块会陆续加上单据。 */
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
