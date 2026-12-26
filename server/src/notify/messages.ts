import { sql } from 'kysely';
import type { NotifyEvent, Role } from '../db/schema.js';
import { sha256 } from '../lib/tokens.js';
import type { Conn } from '../materials/service.js';
import { yuan } from '../orders/service.js';

/** 正文里的网址先用这个占位，发送时换成系统网址 */
export const BASE = '{{BASE}}';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const cut = (s: string, max: number) => ([...s].length > max ? [...s].slice(0, max - 1).join('') + '…' : s);

/** 消息会经过第三方平台：手写内容里像手机号、银行账号的长数字一律遮住 */
export const mask = (s: string) => s.replace(/\d(?:[\s-]?\d){6,}/g, '***');

/** 北京时间，如 2026-12-26 09:30 */
const timeCN = (d: Date) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');

interface OrderInfo {
  order_no: string;
  summary: string;
  project: string | null;
  total: number;
  urgent: number;
  reject_reason: string | null;
}

/** 普通账号在微信里只看得到标题，所以关键信息都在标题里；最多 100 字，单号一定保留 */
export function orderTitle(event: Exclude<NotifyEvent, 'test'>, o: OrderInfo): string {
  const what = cut(mask(o.summary), 32);
  const project = cut(mask(o.project ?? '没选项目'), 20);
  const money = `${yuan(o.total).replace(/\.00$/, '')} 元`;
  const no = `单号 ${o.order_no}`;
  const parts = {
    pending: ['待审批', what, project, money, no],
    remind: ['催办', '待审批', what, project, money, no],
    to_fill: ['待补充', what, project, no],
    to_pay: ['待付款', what, project, money, no],
    approved: ['已批准', what, money, no],
    rejected: ['已驳回', no, `原因：${mask(o.reject_reason ?? '')}`],
  }[event];
  return cut([...(o.urgent ? ['加急'] : []), ...parts].join('｜'), 100);
}

interface NewMessage {
  event: NotifyEvent;
  userId: number;
  title: string;
  content: string;
  urgent: boolean;
  orderId?: number;
  orderVersion?: number;
  dedupeKey?: string;
  createdBy?: number;
}

/** 放进队列，由后台任务发送。返回编号；同一件事已经提醒过的返回 null。 */
export async function enqueue(db: Conn, m: NewMessage): Promise<number | null> {
  const r = await db
    .insertInto('notify_messages')
    .ignore()
    .values({
      event: m.event,
      user_id: m.userId,
      order_id: m.orderId ?? null,
      order_version: m.orderVersion ?? null,
      title: m.title,
      content: m.content,
      content_hash: sha256(`${m.title}\n${m.content}`),
      urgent: m.urgent ? 1 : 0,
      dedupe_key: m.dedupeKey ?? null,
      created_by: m.createdBy ?? null,
      next_at: new Date(),
    })
    .executeTakeFirst();
  return Number(r.numInsertedOrUpdatedRows) ? Number(r.insertId) : null;
}

/** 收得到推送的人：账号正常，并且设置了推送方式 */
function receivers(db: Conn) {
  return db.selectFrom('users as u').select(['u.id', 'u.name']).where('u.status', '=', 'active').where('u.push_mode', '!=', 'none');
}
function withRole(db: Conn, role: Role) {
  return receivers(db)
    .innerJoin('user_roles as r', 'r.user_id', 'u.id')
    .where('r.role', '=', role)
    .where('r.revoked_at', 'is', null)
    .orderBy('u.id')
    .execute();
}

/**
 * 待审批发给总经理。总经理自己提交的单不能自己批，就发给管理员。
 */
async function approvers(db: Conn, submitters: number[]) {
  const can = (role: Role) =>
    db
      .selectFrom('users as u')
      .innerJoin('user_roles as r', 'r.user_id', 'u.id')
      .select('u.id')
      .where('u.status', '=', 'active')
      .where('r.role', '=', role)
      .where('r.revoked_at', 'is', null)
      .where('u.id', 'not in', submitters)
      .execute();
  const gms = await can('gm');
  const ids = (gms.length ? gms : await can('admin')).map((u) => u.id);
  return ids.length ? receivers(db).where('u.id', 'in', ids).orderBy('u.id').execute() : [];
}

const LINK_TEXT = { pending: '去审批', remind: '去审批', to_fill: '去补充', to_pay: '去查看', approved: '去查看', rejected: '去修改' } as const;

/** 单据有变化时调用，和改单据在同一个事务里：单据没改成，消息也不会发 */
export async function notifyOrder(db: Conn, orderId: number, event: Exclude<NotifyEvent, 'test'>): Promise<void> {
  const o = await db
    .selectFrom('purchase_orders as o')
    .leftJoin('projects as p', 'p.id', 'o.project_id')
    .innerJoin('users as c', 'c.id', 'o.created_by')
    .leftJoin('users as s', 's.id', 'o.submitted_by')
    .select(['o.order_no', 'o.version', 'o.summary', 'o.total', 'o.urgent', 'o.reject_reason', 'o.created_by', 'o.submitted_by', 'o.submitted_at'])
    .select(['p.name as project', 'c.name as creator', 's.name as submitter'])
    .where('o.id', '=', orderId)
    .executeTakeFirstOrThrow();
  const to =
    event === 'pending' || event === 'remind'
      ? await approvers(db, [o.created_by, o.submitted_by ?? o.created_by])
      : event === 'to_fill'
        ? await withRole(db, 'buyer')
        : event === 'to_pay'
          ? await withRole(db, 'finance')
          : // 审批结果给提交人；采购员帮忙补充后提交的，两个人都通知
            await receivers(db)
              .where('u.id', 'in', [...new Set([o.created_by, o.submitted_by ?? o.created_by])])
              .orderBy('u.id')
              .execute();
  if (!to.length) return;
  const title = orderTitle(event, { ...o, order_no: o.order_no! });
  const url = `${BASE}/o/${o.order_no}`;
  const lines = [
    `提交人：${o.creator}${o.submitter && o.submitter !== o.creator ? `（${o.submitter} 补充）` : ''}`,
    // 交给采购员补充的还没有提交审批，写交过来的时间
    `提交时间：${timeCN(event === 'to_fill' ? new Date() : (o.submitted_at ?? new Date()))}`,
  ];
  if (event === 'rejected') lines.push(`驳回原因：${mask(o.reject_reason ?? '')}`);
  for (const u of to) {
    // 每人各发一条，写上收件人，内容就各不相同，不会碰到"同样内容 1 小时 3 条"的限制
    const content = [`收件人：${u.name}`, ...lines].map((l) => `<p>${esc(l)}</p>`).join('') + `<p><a href="${url}">${LINK_TEXT[event]}</a></p><p>打不开时，复制这个网址到浏览器：<br>${url}</p>`;
    await enqueue(db, {
      event,
      userId: u.id,
      title,
      content,
      urgent: !!o.urgent,
      orderId,
      orderVersion: o.version,
      dedupeKey: event === 'remind' ? `remind:${orderId}:${o.version}:${u.id}` : undefined,
    });
  }
}

/** 普通单 24 小时、加急单 2 小时没审批的，再提醒审批的人一次 */
export async function enqueueReminders(db: Conn, now = new Date()): Promise<void> {
  const ago = (h: number) => new Date(now.getTime() - h * 3600_000);
  const rows = await db
    .selectFrom('purchase_orders as o')
    .select('o.id')
    .where('o.status', '=', 'pending')
    .where((eb) => eb.or([eb('o.submitted_at', '<=', ago(24)), eb.and([eb('o.urgent', '=', 1), eb('o.submitted_at', '<=', ago(2))])]))
    .where(
      sql<boolean>`not exists (select 1 from notify_messages n where n.order_id = o.id and n.order_version = o.version and n.event = 'remind')`,
    )
    .limit(50)
    .execute();
  for (const o of rows) await notifyOrder(db, o.id, 'remind');
}

export async function enqueueTest(db: Conn, user: { id: number; name: string }, by: number): Promise<number> {
  const at = timeCN(new Date());
  return (await enqueue(db, {
    event: 'test',
    userId: user.id,
    title: `测试消息｜采购系统｜${user.name}，收到说明推送设置好了`,
    content: `<p>收件人：${esc(user.name)}</p><p>发送时间：${at}</p><p><a href="${BASE}/">打开采购系统</a></p><p>打不开时，复制这个网址到浏览器：<br>${BASE}/</p>`,
    urgent: true,
    createdBy: by,
  }))!;
}
