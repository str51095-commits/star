import type { FastifyInstance } from 'fastify';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import { requireRole } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import type { Database, PurchaseOrdersTable } from '../db/schema.js';
import { MAX_FILE, saveAttachment, storageOrFail } from '../files/attachments.js';
import type { FileStorage } from '../files/storage.js';
import { daysUntil, todayCN } from '../lib/dates.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam, pageQuery } from '../lib/params.js';
import type { SecretBox } from '../lib/secretbox.js';
import { cleanText } from '../lib/text.js';
import { parse } from '../lib/validate.js';
import { stale, UNRECEIVED, yuan } from '../orders/service.js';
import { awaitingFen, isAwaiting } from '../receiving/service.js';
import { contextOf, lastAccount, payWarnings, RECEIPT_FILE, saveAccount } from './service.js';

type Order = Selectable<PurchaseOrdersTable>;
const line = (label: string, max: number) =>
  z
    .string(`请填写${label}`)
    .transform(cleanText)
    .pipe(z.string().min(1, `请填写${label}`).max(max, `${label}最多 ${max} 个字`));

const paySchema = z.object({
  version: z.number('请刷新页面后重试').int().positive(),
  holder: line('收款户名', 100),
  bank: line('开户行', 100),
  account: z
    .string('请填写账号')
    .transform((v) => cleanText(v).normalize('NFKC').replace(/\s/g, '').toUpperCase())
    .pipe(
      z
        .string()
        .min(1, '请填写账号')
        .regex(/^(?=(?:.*\d){6})[0-9A-Z-]{6,40}$/, '账号不对，请核对。账号一般是一长串数字'),
    ),
  paidOn: z.iso.date('请选择付款日期'),
  /** 已经看过并确认核实的提醒 */
  confirmed: z.array(z.string().max(30)).max(5).default([]),
});

export async function paymentRoutes(app: FastifyInstance, opts: { db: DB; storage: FileStorage | null; box: SecretBox }) {
  const { db, storage, box } = opts;

  async function lockOrder(trx: Transaction<Database>, id: number): Promise<Order> {
    const o = await trx.selectFrom('purchase_orders').selectAll().where('id', '=', id).where('status', '!=', 'draft').forUpdate().executeTakeFirst();
    if (!o) throw notFound('找不到这张单');
    return o;
  }
  async function lastOf(conn: Parameters<typeof lastAccount>[0], supplierId: number) {
    const a = await lastAccount(conn, supplierId);
    return a ? { holder: a.holder, bank: a.bank, tail: a.account_tail, account: box.open(a.account_enc, contextOf(supplierId)) ?? '', paidOn: a.paid_on } : null;
  }

  /** 登记付款页：金额、供应商、上次用的账户 */
  app.get('/:id/payment-form', async (req) => {
    requireRole(req, 'finance');
    const o = await db
      .selectFrom('purchase_orders as o')
      .innerJoin('suppliers as s', 's.id', 'o.supplier_id')
      .selectAll('o')
      .select('s.name as supplier')
      .where('o.id', '=', idParam(req))
      .where('o.status', '!=', 'draft')
      .executeTakeFirst();
    if (!o) throw notFound('找不到这张单');
    if (o.status !== 'to_pay') throw stale(o);
    const contract = await db.selectFrom('attachments').select('id').where('owner_type', '=', 'order_contract').where('owner_id', '=', o.id).where('voided_at', 'is', null).limit(1).executeTakeFirst();
    return {
      id: o.id,
      orderNo: o.order_no,
      version: o.version,
      summary: o.summary,
      urgent: !!o.urgent,
      amount: yuan(o.approved_amount!),
      supplier: o.supplier,
      today: todayCN(),
      last: await lastOf(db, o.supplier_id!),
      filesEnabled: storage !== null,
      /** 只提醒，不拦着付款 */
      noContract: storage !== null && !contract,
    };
  });

  /** 登记付款：一次付清，金额只能是批准的总金额，页面传来的金额一律不看 */
  app.post('/:id/pay', async (req) => {
    const auth = requireRole(req, 'finance');
    const id = idParam(req);
    const b = parse(paySchema, req.body);
    if (b.paidOn > todayCN()) throw badRequest('付款日期不能晚于今天。请在付完款以后再登记');
    await db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id);
      if (o.status !== 'to_pay') throw stale(o);
      if (o.version !== b.version) throw conflict('这张单重新审批过，金额可能变了，请刷新后再看');
      const amount = o.approved_amount;
      if (!amount || amount !== o.total) throw new Error(`单据 ${o.order_no} 的批准金额和总金额对不上`);
      // 锁住供应商：同时登记两张单时，账户不会存成两条
      const s = await trx.selectFrom('suppliers').select(['id', 'name']).where('id', '=', o.supplier_id!).forUpdate().executeTakeFirstOrThrow();
      const warnings = payWarnings(b, s.name, await lastOf(trx, s.id));
      if (warnings.some((w) => !b.confirmed.includes(w.code))) throw conflict('请先打电话向供应商核实收款账户', { warnings });
      const accountId = await saveAccount(trx, box, s.id, b, auth.userId);
      const r = await trx
        .insertInto('payments')
        .values({ order_id: id, order_version: o.version, amount, account_id: accountId, paid_on: b.paidOn, created_by: auth.userId })
        .executeTakeFirstOrThrow();
      await trx.updateTable('purchase_orders').set({ status: 'to_receive', rev: o.rev + 1 }).where('id', '=', id).execute();
      // 记录里不写账户内容：操作记录凡是能看这张单的人都能看到
      await writeLog(trx, {
        targetType: 'order',
        targetId: id,
        action: 'pay',
        operatorId: auth.userId,
        fromStatus: 'to_pay',
        toStatus: 'to_receive',
        detail: { paymentId: Number(r.insertId), amount: yuan(amount), paidOn: b.paidOn, warnings: warnings.map((w) => w.code) },
        ip: req.ip,
      });
    });
    return { ok: true };
  });

  /** 登记错了：作废这次登记，回到待付款重新登记。记录保留。开始验收以后就不能作废了。 */
  app.post('/:id/payment/void', async (req) => {
    const auth = requireRole(req, 'finance');
    const id = idParam(req);
    const { reason } = parse(z.object({ reason: line('作废原因', 200) }), req.body);
    await db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id);
      if (o.status !== 'to_receive') throw stale(o);
      const exception = await trx.selectFrom('order_exceptions').select('id').where('order_id', '=', id).where('voided_at', 'is', null).limit(1).executeTakeFirst();
      if (exception) throw badRequest('这张单已经登记了到货异常，付款登记不能作废了');
      const p = await trx.selectFrom('payments').selectAll().where('order_id', '=', id).where('voided_at', 'is', null).forUpdate().executeTakeFirstOrThrow();
      const voided = { voided_by: auth.userId, voided_at: new Date(), void_reason: reason };
      await trx.updateTable('payments').set(voided).where('id', '=', p.id).execute();
      // 这个账户没有别的付款用过，说明是跟着登记错的，一起作废
      const other = await trx.selectFrom('payments').select('id').where('account_id', '=', p.account_id).where('voided_at', 'is', null).limit(1).executeTakeFirst();
      if (!other) await trx.updateTable('supplier_bank_accounts').set(voided).where('id', '=', p.account_id).execute();
      await trx.updateTable('purchase_orders').set({ status: 'to_pay', rev: o.rev + 1 }).where('id', '=', id).execute();
      await writeLog(trx, {
        targetType: 'order',
        targetId: id,
        action: 'void_payment',
        operatorId: auth.userId,
        fromStatus: 'to_receive',
        toStatus: 'to_pay',
        detail: { paymentId: p.id, amount: yuan(p.amount), paidOn: p.paid_on, reason },
        ip: req.ip,
      });
    });
    return { ok: true };
  });

  /** 已付款未到货：清单和总金额。金额按 D10 算：没到的数量 × 单价，不含运费。 */
  app.get('/unreceived', async (req) => {
    requireRole(req, 'gm', 'buyer', 'finance');
    const { limit, offset } = pageQuery(req);
    const today = todayCN();
    const base = db.selectFrom('purchase_orders as o').where('o.status', 'in', UNRECEIVED).where(isAwaiting);
    const sum = await base
      .select([
        sql<number>`count(*)`.as('n'),
        sql<string>`coalesce(sum(${awaitingFen}), 0)`.as('amount'),
        sql<number>`coalesce(sum(o.expected_on < ${today}), 0)`.as('overdue'),
      ])
      .executeTakeFirstOrThrow();
    const rows = await base
      .innerJoin('payments as y', 'y.active_order_id', 'o.id')
      .leftJoin('projects as p', 'p.id', 'o.project_id')
      .leftJoin('suppliers as s', 's.id', 'o.supplier_id')
      .innerJoin('users as u', 'u.id', 'o.created_by')
      .select(['o.id', 'o.order_no', 'o.summary', 'o.status', 'o.expected_on', 'y.paid_on', 'p.name as project', 's.name as supplier', 'u.name as creator'])
      .select(awaitingFen.as('amount'))
      .orderBy('o.expected_on')
      .orderBy('o.id')
      .limit(limit)
      .offset(offset)
      .execute();
    return {
      total: Number(sum.n),
      amount: yuan(BigInt(sum.amount)),
      overdue: Number(sum.overdue),
      items: rows.map((o) => ({
        id: o.id,
        orderNo: o.order_no,
        summary: o.summary,
        project: o.project,
        supplier: o.supplier,
        creator: o.creator,
        amount: yuan(BigInt(o.amount)),
        partial: o.status === 'partial',
        paidOn: o.paid_on,
        expectedOn: o.expected_on,
        overdueDays: o.expected_on ? Math.max(0, -daysUntil(o.expected_on, today)) : 0,
      })),
    };
  });

  // ---------- 回单 ----------

  async function activePayment(orderId: number) {
    const p = await db.selectFrom('payments').select('id').where('order_id', '=', orderId).where('voided_at', 'is', null).executeTakeFirst();
    if (!p) throw notFound('这张单还没有登记付款');
    return p;
  }

  app.post('/:id/payment/files/:fid/void', async (req) => {
    const auth = requireRole(req, 'finance');
    const id = idParam(req);
    const fid = idParam(req, 'fid');
    const p = await activePayment(id);
    await db.transaction().execute(async (trx) => {
      const r = await trx
        .updateTable('attachments')
        .set({ voided_by: auth.userId, voided_at: new Date() })
        .where('id', '=', fid)
        .where('owner_type', '=', RECEIPT_FILE)
        .where('owner_id', '=', p.id)
        .where('voided_at', 'is', null)
        .executeTakeFirst();
      if (!Number(r.numUpdatedRows)) throw notFound('找不到这个附件');
      await writeLog(trx, { targetType: 'order', targetId: id, action: 'void_receipt', operatorId: auth.userId, detail: { attachmentId: fid }, ip: req.ip });
    });
    return { ok: true };
  });

  await app.register(async (sub) => {
    // 先核对权限再接收文件
    sub.addHook('onRequest', async (req) => {
      requireRole(req, 'finance');
      storageOrFail(storage);
      await activePayment(idParam(req));
    });
    sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE }, (_req, body, done) => done(null, body));
    sub.post('/:id/payment/files', { bodyLimit: MAX_FILE }, async (req) => {
      const auth = requireRole(req, 'finance');
      const id = idParam(req);
      const p = await activePayment(id);
      const fileId = await saveAttachment(db, storage, req, { type: RECEIPT_FILE, id: p.id, userId: auth.userId });
      await writeLog(db, { targetType: 'order', targetId: id, action: 'add_receipt', operatorId: auth.userId, detail: { attachmentId: fileId }, ip: req.ip });
      return { id: fileId };
    });
  });
}
