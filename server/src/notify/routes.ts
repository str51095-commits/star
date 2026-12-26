import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { requireRole } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import type { NotifyEvent, NotifyStatus, Role } from '../db/schema.js';
import { notFound } from '../lib/errors.js';
import { idParam, pageQuery } from '../lib/params.js';
import { ROLE_LABELS } from '../lib/roles.js';
import { getSetting } from '../lib/settings.js';
import { onCallback, quota, WORKER_KEY } from './dispatcher.js';

const STATUS_LABELS: Record<NotifyStatus, string> = {
  queued: '排队中',
  sending: '正在发送',
  sent: '已发出，等结果',
  delivered: '已送达',
  unconfirmed: '未确认',
  failed: '没发出去',
  skipped: '没有发',
};
const EVENT_LABELS: Record<NotifyEvent, string> = {
  pending: '待审批',
  remind: '催办',
  to_fill: '待补充',
  to_pay: '待付款',
  approved: '已批准',
  rejected: '已驳回',
  overdue: '到货超期',
  invoice: '待传发票',
  test: '测试',
};

export async function notifyCallbackRoutes(app: FastifyInstance, opts: { db: DB }) {
  // 对方的请求格式不由我们控制：不管标的是什么类型，都按文字收下来自己解析
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) => {
    try {
      done(null, JSON.parse(String(body)));
    } catch {
      done(null, null);
    }
  });
  app.post<{ Params: { key: string } }>('/:key', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
    if (!(await onCallback(opts.db, req.params.key, req.body))) throw notFound('找不到');
    return { code: 200 };
  });
}

export async function pushAdminRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;

  /** 设置好了没有、今天用了几条、谁还没设置 */
  app.get('/', async (req) => {
    requireRole(req, 'admin');
    const worker = JSON.parse(await getSetting(db, WORKER_KEY, '{}')) as { configured?: boolean; at?: string };
    const missing = await db
      .selectFrom('users as u')
      .innerJoin('user_roles as r', 'r.user_id', 'u.id')
      .select(['u.id', 'u.name', sql<string>`group_concat(r.role)`.as('roles')])
      .where('u.status', '=', 'active')
      .where('u.push_mode', '=', 'none')
      .where('r.revoked_at', 'is', null)
      .where('r.role', 'in', ['gm', 'finance'])
      .groupBy(['u.id', 'u.name'])
      .execute();
    return {
      configured: !!worker.configured,
      workerAlive: !!worker.at && Date.now() - Date.parse(worker.at) < 5 * 60_000,
      ...(await quota(db)),
      missing: missing.map((m) => ({ id: m.id, name: m.name, roles: m.roles.split(',').map((r) => ROLE_LABELS[r as Role]) })),
    };
  });

  const base = () => db.selectFrom('notify_messages as m').innerJoin('users as u', 'u.id', 'm.user_id');
  const rows = (q: ReturnType<typeof base>) =>
    q
      .leftJoin('purchase_orders as o', 'o.id', 'm.order_id')
      .select(['m.id', 'm.event', 'm.title', 'm.status', 'm.attempts', 'm.error', 'm.next_at', 'm.sent_at', 'm.created_at', 'u.name as user', 'o.order_no']);
  const view = (m: Awaited<ReturnType<ReturnType<typeof rows>['execute']>>[number]) => ({
    id: m.id,
    event: EVENT_LABELS[m.event],
    title: m.title,
    status: m.status,
    statusLabel: m.status === 'queued' && m.attempts > 0 ? '等着重发' : STATUS_LABELS[m.status],
    attempts: m.attempts,
    error: m.error,
    nextAt: m.status === 'queued' ? m.next_at : null,
    sentAt: m.sent_at,
    createdAt: m.created_at,
    user: m.user,
    orderNo: m.order_no,
  });

  app.get('/messages', async (req) => {
    requireRole(req, 'admin');
    const { limit, offset } = pageQuery(req);
    const want = String((req.query as { status?: string }).status ?? '')
      .split(',')
      .filter((s): s is NotifyStatus => s in STATUS_LABELS);
    let list = base();
    if (want.length) list = list.where('m.status', 'in', want);
    const total = await list.select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow();
    const items = await rows(list).orderBy('m.id', 'desc').limit(limit).offset(offset).execute();
    return { total: Number(total.n), items: items.map(view) };
  });

  app.get('/messages/:id', async (req) => {
    requireRole(req, 'admin');
    const m = await rows(base()).where('m.id', '=', idParam(req)).executeTakeFirst();
    if (!m) throw notFound();
    return view(m);
  });
}
