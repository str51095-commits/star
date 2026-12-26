import { sql, type Selectable } from 'kysely';
import type { DB } from '../db/index.js';
import type { NotifyMessagesTable, Role } from '../db/schema.js';
import { raiseAlert, resolveAlert } from '../lib/alerts.js';
import { todayCN } from '../lib/dates.js';
import { getSetting, setSetting } from '../lib/settings.js';
import { randomToken } from '../lib/tokens.js';
import type { Conn } from '../materials/service.js';
import { UNRECEIVED } from '../orders/service.js';
import type { PushChannel } from './channel.js';
import { BASE } from './messages.js';

type Message = Selectable<NotifyMessagesTable>;

export const MAX_ATTEMPTS = 3; // 第一次 + 重试 2 次
const PER_MINUTE = 5;
const SAME_PER_HOUR = 3;
const RETRY_MS = 10 * 60_000;
const CONFIRM_MS = 30 * 60_000;
const BLOCK_MS = 60 * 60_000;

const PAUSE_KEY = 'push_paused_until';
export const WORKER_KEY = 'push_worker';

/** 夜里 22:00～7:00（北京时间）只发加急的 */
export function quietNow(now: Date): boolean {
  const h = new Date(now.getTime() + 8 * 3600_000).getUTCHours();
  return h >= 22 || h < 7;
}

/** 今天已经发了几条、上限几条、是不是暂停中 */
export async function quota(db: Conn, now = new Date()) {
  const dayStart = new Date(Date.parse(todayCN(now) + 'T00:00:00Z') - 8 * 3600_000);
  const r = await db.selectFrom('notify_attempts').select(sql<number>`count(*)`.as('n')).where('sent_at', '>=', dayStart).executeTakeFirstOrThrow();
  const limit = Number(await getSetting(db as DB, 'push_daily_limit', '150')) || 150;
  const paused = new Date(await getSetting(db as DB, PAUSE_KEY, '1970-01-01T00:00:00Z'));
  return { used: Number(r.n), limit, pausedUntil: paused > now ? paused : null };
}

const ROLES_OF: Partial<Record<Message['event'], Role[]>> = { pending: ['gm'], remind: ['gm'], to_fill: ['buyer'], to_pay: ['finance'], overdue: ['buyer', 'gm'] };

/** 发之前再看一眼还用不用发：排队（比如夜里）的时候单据可能已经处理了，人可能已经换岗了 */
async function target(db: Conn, m: Message, now: Date): Promise<{ to: string | null } | { skip: string }> {
  const u = await db.selectFrom('users').select(['status', 'push_mode', 'pushplus_to_token']).where('id', '=', m.user_id).executeTakeFirstOrThrow();
  if (u.status !== 'active') return { skip: '员工账号不是正常状态' };
  if (u.push_mode === 'none' || (u.push_mode === 'friend' && !u.pushplus_to_token)) return { skip: '这位员工没有设置微信推送' };
  const roles = ROLES_OF[m.event];
  if (roles) {
    const has = await db.selectFrom('user_roles').select('id').where('user_id', '=', m.user_id).where('role', 'in', roles).where('revoked_at', 'is', null).executeTakeFirst();
    if (!has) return { skip: '这位员工已经不是这个角色了' };
  }
  if (m.order_id !== null) {
    const o = await db.selectFrom('purchase_orders').select(['status', 'version', 'expected_on']).where('id', '=', m.order_id).executeTakeFirstOrThrow();
    const live =
      o.version === m.order_version &&
      {
        pending: o.status === 'pending',
        remind: o.status === 'pending',
        to_fill: o.status === 'to_fill',
        to_pay: o.status === 'to_pay',
        approved: !['revising', 'voided'].includes(o.status),
        rejected: o.status === 'rejected',
        overdue: UNRECEIVED.includes(o.status) && !!o.expected_on && o.expected_on < todayCN(now),
        invoice: o.status === 'to_invoice',
        test: true,
      }[m.event];
    if (!live) return { skip: '单据已经处理过了，不用再发' };
  }
  if (m.expense_id !== null) {
    const e = await db.selectFrom('expenses').select(['status', 'version']).where('id', '=', m.expense_id).executeTakeFirstOrThrow();
    // "已批准"的付了款也照发；其他的，单据一有变化就不用发了
    const live = m.event === 'approved' ? e.status !== 'voided' : e.version === m.expense_version;
    if (!live) return { skip: '单据已经处理过了，不用再发' };
  }
  return { to: u.push_mode === 'friend' ? u.pushplus_to_token : null };
}

/** 没发成：10 分钟后再试，最多再试 2 次；测试消息不重试，马上告诉管理员结果 */
async function fail(db: DB, m: Message, error: string, now: Date): Promise<void> {
  const retry = m.event !== 'test' && m.attempts < MAX_ATTEMPTS;
  await db
    .updateTable('notify_messages')
    .set(retry ? { status: 'queued', next_at: new Date(now.getTime() + RETRY_MS), error } : { status: 'failed', finished_at: now, error })
    .where('id', '=', m.id)
    .execute();
  if (!retry && m.event !== 'test') {
    await raiseAlert(db, { type: 'push', key: 'push_failed', title: '有微信推送没发出去', detail: `${m.title}：${error}`.slice(0, 500) });
  }
}

/** 收到回调。key 是每次发送时生成的随机码，对不上的一律不理。 */
export async function onCallback(db: DB, key: string, body: unknown, now = new Date()): Promise<boolean> {
  const info = (body as { messageInfo?: { sendStatus?: unknown; shortCode?: unknown; message?: unknown } } | null)?.messageInfo;
  const status = Number(info?.sendStatus);
  const a = await db.selectFrom('notify_attempts').selectAll().where('callback_key', '=', key).executeTakeFirst();
  if (!a) return false;
  // 0 未发送、1 发送中：还没有结果
  if (status !== 2 && status !== 3) return true;
  const ok = status === 2;
  const error = ok ? null : `PushPlus 发送失败：${String(info?.message || '没有说明原因')}`.slice(0, 300);
  const failed = await db.transaction().execute(async (trx) => {
    const m = await trx.selectFrom('notify_messages').selectAll().where('id', '=', a.message_id).forUpdate().executeTakeFirstOrThrow();
    const r = await trx
      .updateTable('notify_attempts')
      .set({ result: ok ? 'delivered' : 'failed', error, finished_at: now, short_code: a.short_code ?? (typeof info?.shortCode === 'string' ? info.shortCode.slice(0, 100) : null) })
      .where('id', '=', a.id)
      .where((eb) => eb.or([eb('result', 'is', null), eb('result', '=', 'failed')]))
      .executeTakeFirst();
    if (!Number(r.numUpdatedRows) || m.status === 'delivered') return null;
    if (ok) {
      await trx.updateTable('notify_messages').set({ status: 'delivered', finished_at: now, error: null }).where('id', '=', m.id).execute();
      return null;
    }
    // 上一次发送的失败回调来晚了，已经在重发：以新的为准
    return a.attempt_no === m.attempts && ['sending', 'sent', 'unconfirmed'].includes(m.status) ? m : null;
  });
  if (failed) await fail(db, failed, error!, now);
  return true;
}

/** 半小时没收到回调的标"未确认"，不自动重发，免得重复打扰 */
async function expire(db: DB, now: Date): Promise<void> {
  const rows = await db
    .selectFrom('notify_messages')
    .select(['id', 'title', 'event'])
    .where('status', 'in', ['sending', 'sent'])
    .where('sent_at', '<', new Date(now.getTime() - CONFIRM_MS))
    .execute();
  for (const m of rows) {
    const r = await db
      .updateTable('notify_messages')
      .set({ status: 'unconfirmed', finished_at: now, error: '30 分钟没收到送达结果' })
      .where('id', '=', m.id)
      .where('status', 'in', ['sending', 'sent'])
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) && m.event !== 'test') {
      await raiseAlert(db, { type: 'push', key: 'push_unconfirmed', title: '有微信推送不确定有没有送达', detail: `${m.title}：30 分钟没收到送达结果。请问一下对方有没有收到。`.slice(0, 500) });
    }
  }
}

/** 发一条。返回 true 表示发了一条，可能还有别的要发。只能有一个后台任务进程在跑。 */
export async function dispatchOne(db: DB, opts: { channel: PushChannel | null; publicUrl: string; now?: () => Date }): Promise<boolean> {
  const clock = opts.now ?? (() => new Date());
  const now = clock();
  await expire(db, now);
  if (!opts.channel) {
    // 没设置好之前的消息不攒着，免得设置好以后一下子全发出去
    await db.updateTable('notify_messages').set({ status: 'skipped', finished_at: now, error: '微信推送还没有设置' }).where('status', '=', 'queued').execute();
    return false;
  }
  const q = await quota(db, now);
  if (q.pausedUntil) return false;
  let due = db.selectFrom('notify_messages').selectAll().where('status', '=', 'queued').where('next_at', '<=', now);
  if (quietNow(now)) due = due.where('urgent', '=', 1);
  const list = await due.orderBy('urgent', 'desc').orderBy('id').limit(50).execute();
  if (!list.length) return false;

  const day = todayCN(now);
  if (q.used >= q.limit) {
    await raiseAlert(db, { type: 'push', key: `push_quota_${day}`, title: `今天的微信推送已用完（${q.limit} 条）`, detail: '剩下的明天再发。请直接看系统里的"我的待办"。' });
    return false;
  }
  const minute = await db.selectFrom('notify_attempts').select(sql<number>`count(*)`.as('n')).where('sent_at', '>', new Date(now.getTime() - 61_000)).executeTakeFirstOrThrow();
  if (Number(minute.n) >= PER_MINUTE) return false;

  for (const m of list) {
    const t = await target(db, m, now);
    if ('skip' in t) {
      await db.updateTable('notify_messages').set({ status: 'skipped', finished_at: now, error: t.skip }).where('id', '=', m.id).where('status', '=', 'queued').execute();
      continue;
    }
    const same = await db
      .selectFrom('notify_attempts as a')
      .innerJoin('notify_messages as n', 'n.id', 'a.message_id')
      .select('a.sent_at')
      .where('n.content_hash', '=', m.content_hash)
      .where('a.sent_at', '>', new Date(now.getTime() - 3600_000))
      .orderBy('a.sent_at')
      .execute();
    if (same.length >= SAME_PER_HOUR) {
      await db.updateTable('notify_messages').set({ next_at: new Date(same[0]!.sent_at.getTime() + 3600_000) }).where('id', '=', m.id).execute();
      continue;
    }

    // 先记下"正在发"再真正发送：中途断电也不会重复发
    const no = m.attempts + 1;
    const key = randomToken(24);
    const claimed = await db.transaction().execute(async (trx) => {
      const r = await trx.updateTable('notify_messages').set({ status: 'sending', attempts: no, sent_at: now }).where('id', '=', m.id).where('status', '=', 'queued').executeTakeFirst();
      if (!Number(r.numUpdatedRows)) return false;
      await trx.insertInto('notify_attempts').values({ message_id: m.id, attempt_no: no, callback_key: key, sent_at: now }).execute();
      return true;
    });
    if (!claimed) continue;

    const res = await opts.channel.send({
      title: m.title,
      content: m.content.replaceAll(BASE, opts.publicUrl),
      to: t.to,
      callbackUrl: `${opts.publicUrl}/api/notify/callback/${key}`,
    });
    const done = clock();
    await db.updateTable('notify_attempts').set({ code: res.code, ...(res.shortCode ? { short_code: res.shortCode } : {}) }).where('callback_key', '=', key).execute();
    if (res.accepted) {
      // 回调可能比这里还早到，已经有结果的就不动
      await db.updateTable('notify_messages').set({ status: 'sent', error: null }).where('id', '=', m.id).where('status', '=', 'sending').execute();
      await resolveAlert(db, 'push_account');
    } else {
      await db.updateTable('notify_attempts').set({ result: 'failed', error: res.error, finished_at: done }).where('callback_key', '=', key).where('result', 'is', null).execute();
      const cur = await db.selectFrom('notify_messages').selectAll().where('id', '=', m.id).executeTakeFirstOrThrow();
      if (cur.status === 'sending') {
        if (res.blocked && m.event !== 'test') {
          // 账号被限制不算这条消息的错，不占重试次数
          await db.updateTable('notify_messages').set({ status: 'queued', attempts: m.attempts, next_at: new Date(done.getTime() + BLOCK_MS), error: res.error }).where('id', '=', m.id).execute();
        } else await fail(db, cur, res.error ?? '发送失败', done);
      }
      if (res.blocked) await setSetting(db, PAUSE_KEY, new Date(done.getTime() + BLOCK_MS).toISOString());
      if (res.blocked || res.misconfigured) await raiseAlert(db, { type: 'push', key: 'push_account', title: '微信推送账号有问题，消息发不出去', detail: res.error ?? undefined });
    }
    const used = q.used + 1;
    if (used >= Math.floor(q.limit * 0.8) && used < q.limit) {
      await raiseAlert(db, { type: 'push', key: `push_quota_${day}`, title: `今天的微信推送快用完了（${used}/${q.limit}）`, detail: '用完以后今天不再推送，明天恢复。待办不受影响。' });
    }
    return true;
  }
  return false;
}
