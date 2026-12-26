import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import { hasRole, requireUser } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import type { DB } from '../db/index.js';
import type { Database, OrderStatus, PurchaseOrdersTable } from '../db/schema.js';
import { MAX_FILE, saveAttachment, storageOrFail } from '../files/attachments.js';
import type { FileStorage } from '../files/storage.js';
import { todayCN } from '../lib/dates.js';
import { toScaled } from '../lib/decimal.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam, pageQuery } from '../lib/params.js';
import { cleanText } from '../lib/text.js';
import { parse } from '../lib/validate.js';
import { canView, lockOrder, ORDER_STATUS_LABELS, permissions, stale, UNRECEIVED, yuan } from '../orders/service.js';
import { lockMaterials, moveStock, qty, qtyText, type StockLine } from '../stock/service.js';
import { claimFiles, INVOICE_FILE, isAwaiting, loadState, METHOD_LABELS, orderItems, overdueDays, PENDING, PHOTO_FILE, REFUND_FILE, refundFen, settle, type ItemState } from './service.js';

type Order = Selectable<PurchaseOrdersTable>;
type Trx = Transaction<Database>;
type Can = 'receive' | 'voidDelivery' | 'exceptions' | 'refund' | 'invoices' | 'rate';

const text = (label: string, max: number) =>
  z
    .string()
    .transform(cleanText)
    .pipe(z.string().max(max, `${label}最多 ${max} 个字`));
const required = (label: string, max: number) => text(label, max).refine((v) => v.length > 0, `请写明${label}`);
const id = z.number().int().positive().max(4294967295);
const fileIds = z.array(id).max(30, '一次最多传 30 个文件');
const methodSchema = z.enum(['resend', 'exchange', 'refund'], '请选择怎么处理');

const receiveSchema = z.object({
  clientKey: z.string('请刷新页面后重试').regex(/^[\w-]{8,40}$/, '请刷新页面后重试'),
  deliveredOn: z.iso.date('请选择到货日期'),
  /** 页面上看到的收货方式；中途被人改了要重新看一眼 */
  deliveryType: z.enum(['warehouse', 'site']),
  items: z.array(z.object({ itemId: id, received: text('实收数', 30), accepted: text('合格数', 30), reason: text('不合格原因', 200).default('') })).max(50),
  remark: text('备注', 500).default(''),
  photoIds: fileIds.min(1, '每批到货至少拍 1 张照片'),
});
const shortSchema = z.object({
  items: z.array(z.object({ itemId: id, quantity: text('数量', 30) })).min(1, '请填写缺多少').max(50),
  note: text('说明', 200).default(''),
  method: methodSchema.nullable(),
});
const refundSchema = z.object({
  exceptionIds: z.array(id).min(1, '请选择这笔退款对应哪些物资').max(100),
  amount: z.string('请填写到账金额'),
  refundedOn: z.iso.date('请选择到账日期'),
  fileIds: fileIds.min(1, '请上传退款凭证（银行到账截图或回单）'),
});

export async function receivingRoutes(app: FastifyInstance, opts: { db: DB; storage: FileStorage | null }) {
  const { db, storage } = opts;

  const fullName = (i: { name: string; spec: string }) => [i.name, i.spec].filter(Boolean).join(' ');
  const log = (trx: Trx | DB, req: FastifyRequest, o: Order, action: string, to: OrderStatus | null, detail: Record<string, unknown>) =>
    writeLog(trx, {
      targetType: 'order',
      targetId: o.id,
      action,
      operatorId: req.auth!.userId,
      fromStatus: to ? o.status : null,
      toStatus: to,
      detail,
      ip: req.ip,
    });

  /** 有没有权限：状态不对的说状态变了，人不对的说没有权限 */
  function check(auth: AuthInfo, o: Order, what: Can) {
    if (permissions(auth, o)[what]) return;
    const inTime: OrderStatus = what === 'rate' ? 'done' : 'to_receive';
    if (permissions(auth, { ...o, status: inTime })[what]) throw stale(o);
    throw forbidden();
  }

  /**
   * 锁住单据、核对权限、做事、重新算状态，都在一个事务里。
   * 用 read committed：读到的总是最新的，也不会锁住"还没有的行"，几张单同时入库同一种物资只排队、不会互相卡死。
   */
  async function change<T>(req: FastifyRequest, what: Can, action: string, fn: (trx: Trx, o: Order, auth: AuthInfo) => Promise<{ detail: Record<string, unknown>; result?: T } | null>) {
    const auth = requireUser(req);
    return db.transaction().setIsolationLevel('read committed').execute(async (trx) => {
      const o = await lockOrder(trx, idParam(req), auth);
      check(auth, o, what);
      const r = await fn(trx, o, auth);
      if (!r) return { ok: true };
      const fresh = await trx.selectFrom('purchase_orders').selectAll().where('id', '=', o.id).forUpdate().executeTakeFirstOrThrow();
      const status = await settle(trx, fresh);
      await log(trx, req, o, action, status === o.status ? null : status, r.detail);
      if (status === 'done' && o.status !== 'done') await log(trx, req, o, 'done', 'done', {});
      return { ok: true, status, ...r.result };
    });
  }

  // ---------- 待验收列表 ----------

  app.get('/receiving', async (req) => {
    const auth = requireUser(req);
    const { q, limit, offset } = pageQuery(req);
    const words = cleanText(q).split(' ').filter(Boolean).slice(0, 5).map((w) => `%${w.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
    const all = hasRole(auth, 'warehouse');
    const base = db
      .selectFrom('purchase_orders as o')
      .leftJoin('projects as p', 'p.id', 'o.project_id')
      .innerJoin('suppliers as s', 's.id', 'o.supplier_id')
      .innerJoin('users as u', 'u.id', 'o.created_by')
      .where('o.status', 'in', UNRECEIVED)
      .where(isAwaiting)
      .where((eb) =>
        eb.and([
          ...(all ? [] : [eb('o.created_by', '=', auth.userId)]),
          ...words.map((w) => eb.or([eb('o.order_no', 'like', w), eb('o.summary', 'like', w), eb('p.name', 'like', w), eb('s.name', 'like', w), eb('u.name', 'like', w)])),
        ]),
      );
    const total = await base.select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow();
    const rows = await base
      .select(['o.id', 'o.order_no', 'o.status', 'o.summary', 'o.expected_on', 'o.delivery_type', 'o.address', 'o.created_by', 'p.name as project', 's.name as supplier', 'u.name as creator'])
      .orderBy('o.expected_on')
      .orderBy('o.id')
      .limit(limit)
      .offset(offset)
      .execute();
    return {
      total: Number(total.n),
      all,
      items: rows.map((o) => ({
        id: o.id,
        orderNo: o.order_no,
        statusLabel: ORDER_STATUS_LABELS[o.status],
        partial: o.status === 'partial',
        summary: o.summary,
        project: o.project,
        supplier: o.supplier,
        creator: o.creator,
        mine: o.created_by === auth.userId,
        expectedOn: o.expected_on,
        overdueDays: overdueDays(o, true),
        deliveryType: o.delivery_type,
        address: o.address,
      })),
    };
  });

  // ---------- 验收 ----------

  /** 直发现场的，入库以后马上出库到项目。"仓库备货"不是真的项目，货还在库存里。 */
  async function directProject(trx: Trx, o: Order, type: Order['delivery_type']): Promise<number | null> {
    if (type !== 'site' || !o.project_id) return null;
    const p = await trx.selectFrom('projects').select('is_stock').where('id', '=', o.project_id).executeTakeFirstOrThrow();
    return p.is_stock ? null : o.project_id;
  }

  app.post('/:id/deliveries', async (req) => {
    storageOrFail(storage);
    const b = parse(receiveSchema, req.body);
    if (b.deliveredOn > todayCN()) throw badRequest('到货日期不能晚于今天');
    const auth = requireUser(req);
    // 上一次其实已经登记好了，只是手机没收到回复
    const done = await db.selectFrom('deliveries').select('id').where('order_id', '=', idParam(req)).where('client_key', '=', b.clientKey).where('created_by', '=', auth.userId).executeTakeFirst();
    if (done) return { ok: true, id: done.id };

    return change(req, 'receive', 'receive', async (trx, o) => {
      const again = await trx.selectFrom('deliveries').select('id').where('order_id', '=', o.id).where('client_key', '=', b.clientKey).forShare().executeTakeFirst();
      if (again) return null;
      if (o.delivery_type !== b.deliveryType) throw conflict('收货地点刚刚被人改过，请返回重新打开再验收');
      // 和合并物资用一样的加锁顺序：先物资，再明细
      const before = await orderItems(trx, o);
      await lockMaterials(trx, before.map((i) => i.material_id));
      const { items } = await loadState(trx, o, true);
      if (items.some((i, n) => i.material_id !== before[n]!.material_id)) throw conflict('物资刚刚被合并过，请再点一次');

      const seen = new Set<number>();
      const lines = b.items.flatMap((l) => {
        const i = items.find((x) => x.id === l.itemId);
        if (!i || seen.has(i.id)) throw conflict('单据内容变了，请返回重新打开再验收');
        seen.add(i.id);
        const received = toScaled(l.received || '0', 3);
        const accepted = toScaled(l.accepted || '0', 3);
        const name = fullName(i);
        if (received === null || accepted === null) throw badRequest(`"${name}"的数量请填数字，最多 3 位小数`);
        if (accepted > received) throw badRequest(`"${name}"的合格数不能超过实收数`);
        if (received > i.awaiting) throw badRequest(`"${name}"只剩 ${qtyText(i.awaiting)} ${i.stock_unit} 没到，实收数不能超过它`);
        if (accepted < received && !l.reason) throw badRequest(`"${name}"有不合格的，请写明原因`);
        return received ? [{ i, received, accepted, bad: received - accepted, reason: accepted < received ? l.reason : null }] : [];
      });
      if (!lines.length) throw badRequest('请填写这次到了多少');

      const last = await trx.selectFrom('deliveries').select(sql<number>`coalesce(max(batch_no), 0)`.as('n')).where('order_id', '=', o.id).executeTakeFirstOrThrow();
      const batchNo = Number(last.n) + 1;
      const ins = await trx
        .insertInto('deliveries')
        .values({
          order_id: o.id,
          batch_no: batchNo,
          client_key: b.clientKey,
          delivered_on: b.deliveredOn,
          expected_on: o.expected_on,
          delivery_type: b.deliveryType,
          remark: b.remark || null,
          created_by: auth.userId,
        })
        .executeTakeFirstOrThrow();
      const deliveryId = Number(ins.insertId);
      await trx
        .insertInto('delivery_items')
        .values(lines.map((l) => ({ delivery_id: deliveryId, order_item_id: l.i.id, received: qtyText(l.received), accepted: qtyText(l.accepted), reason: l.reason })))
        .execute();
      await claimFiles(trx, b.photoIds, { type: PHOTO_FILE, orderId: o.id, userId: auth.userId }, deliveryId);

      const bad = lines.filter((l) => l.bad > 0n);
      if (bad.length) {
        await trx
          .insertInto('order_exceptions')
          .values(bad.map((l) => ({ order_id: o.id, order_item_id: l.i.id, type: 'rejected' as const, quantity: qtyText(l.bad), note: l.reason, delivery_id: deliveryId, created_by: auth.userId })))
          .execute();
      }

      const good: StockLine[] = lines.filter((l) => l.accepted > 0n).map((l) => ({ materialId: l.i.material_id, quantity: l.accepted, stockUnit: l.i.stock_unit, orderItemId: l.i.id }));
      if (good.length) {
        const projectId = await directProject(trx, o, b.deliveryType);
        await moveStock(trx, { type: projectId ? 'direct_in' : 'purchase_in', by: auth.userId, deliveryId }, good);
        if (projectId) await moveStock(trx, { type: 'direct_out', by: auth.userId, deliveryId, projectId }, good.map((l) => ({ ...l, quantity: -l.quantity })));
      }
      return {
        detail: {
          batchNo,
          deliveredOn: b.deliveredOn,
          items: lines.map((l) => ({ name: fullName(l.i), unit: l.i.stock_unit, received: qtyText(l.received), accepted: qtyText(l.accepted), ...(l.reason ? { reason: l.reason } : {}) })),
        },
        result: { id: deliveryId },
      };
    });
  });

  /** 填错了：作废这一批，入库的数量退出来，记录保留 */
  app.post('/:id/deliveries/:did/void', async (req) => {
    const did = idParam(req, 'did');
    const { reason } = parse(z.object({ reason: required('作废原因', 200) }), req.body);
    return change(req, 'voidDelivery', 'void_delivery', async (trx, o, auth) => {
      const d = await trx.selectFrom('deliveries').selectAll().where('id', '=', did).where('order_id', '=', o.id).forUpdate().executeTakeFirst();
      if (!d) throw notFound('找不到这一批验收');
      if (d.voided_at) throw conflict('这一批已经作废了，请刷新后再看');
      const refunded = await trx.selectFrom('order_exceptions').select('id').where('delivery_id', '=', did).where('refund_id', 'is not', null).where('voided_at', 'is', null).limit(1).executeTakeFirst();
      if (refunded) throw badRequest('这一批里不合格的已经登记了退款。请先让财务作废那笔退款，再作废这一批');

      const before = await orderItems(trx, o);
      await lockMaterials(trx, before.map((i) => i.material_id));
      const items = new Map((await orderItems(trx, o, true)).map((i) => [i.id, i]));
      if (before.some((i) => items.get(i.id)!.material_id !== i.material_id)) throw conflict('物资刚刚被合并过，请再点一次');
      const docs = await trx.selectFrom('stock_docs').selectAll().where('delivery_id', '=', did).where('reversal_of', 'is', null).orderBy('id', 'desc').execute();
      for (const k of docs) {
        const lines = await trx.selectFrom('stock_doc_items').select(['quantity', 'stock_unit', 'order_item_id']).where('doc_id', '=', k.id).orderBy('id').execute();
        await moveStock(
          trx,
          { type: k.type, by: auth.userId, projectId: k.project_id, deliveryId: did, reversalOf: k.id },
          // 物资后来合并过的，从合并后的那条里减
          lines.map((l) => ({ materialId: items.get(l.order_item_id!)!.material_id, quantity: -qty(l.quantity), stockUnit: l.stock_unit, orderItemId: l.order_item_id! })),
        );
      }
      const now = new Date();
      await trx.updateTable('order_exceptions').set({ voided_at: now }).where('delivery_id', '=', did).where('voided_at', 'is', null).execute();
      await trx.updateTable('deliveries').set({ voided_by: auth.userId, voided_at: now, void_reason: reason }).where('id', '=', did).execute();
      return { detail: { batchNo: d.batch_no, reason } };
    });
  });

  // ---------- 异常 ----------

  /** 供应商确定不再发了：登记数量不足 */
  app.post('/:id/shortages', async (req) => {
    const b = parse(shortSchema, req.body);
    if (b.method === 'exchange') throw badRequest('数量不足只能选补货或退款');
    return change(req, 'exceptions', 'shortage', async (trx, o, auth) => {
      const { items } = await loadState(trx, o, true);
      const seen = new Set<number>();
      const lines = b.items.map((l) => {
        const i: ItemState | undefined = items.find((x) => x.id === l.itemId);
        if (!i || seen.has(i.id)) throw conflict('单据内容变了，请刷新后再看');
        seen.add(i.id);
        const q = toScaled(l.quantity, 3);
        if (!q) throw badRequest(`"${fullName(i)}"缺多少请填数字，最多 3 位小数`);
        if (q > i.plain) {
          throw badRequest(
            i.plain > 0n || i.awaiting === 0n
              ? `"${fullName(i)}"只剩 ${qtyText(i.plain)} ${i.stock_unit} 没到，缺的数量不能超过它`
              : `"${fullName(i)}"已经登记过补货或换货了，对方不发的话，在那一条上改成退款`,
          );
        }
        return { i, q };
      });
      const now = new Date();
      await trx
        .insertInto('order_exceptions')
        .values(
          lines.map(({ i, q }) => ({
            order_id: o.id,
            order_item_id: i.id,
            type: 'short' as const,
            quantity: qtyText(q),
            note: b.note || null,
            method: b.method,
            method_by: b.method ? auth.userId : null,
            method_at: b.method ? now : null,
            created_by: auth.userId,
          })),
        )
        .execute();
      return {
        detail: { items: lines.map(({ i, q }) => `${fullName(i)} ${qtyText(q)} ${i.stock_unit}`), method: b.method && METHOD_LABELS[b.method], note: b.note || null },
      };
    });
  });

  app.post('/:id/exceptions/:eid/method', async (req) => {
    const eid = idParam(req, 'eid');
    const { method } = parse(z.object({ method: methodSchema }), req.body);
    return change(req, 'exceptions', 'exception_method', async (trx, o, auth) => {
      const { items, exceptions } = await loadState(trx, o, true);
      const x = exceptions.find((e) => e.id === eid);
      if (!x) throw notFound('找不到这条异常');
      if (x.type === 'short' && method === 'exchange') throw badRequest('数量不足只能选补货或退款');
      if (x.method === method) return null;
      if (x.closed) throw conflict('这条异常已经处理完了，不能再改');
      if (x.method && x.method !== 'refund' && x.left !== x.qty) throw badRequest('对方已经补了一部分。剩下的不再发的话，请登记"数量不足"');
      await trx.updateTable('order_exceptions').set({ method, method_by: auth.userId, method_at: new Date() }).where('id', '=', eid).execute();
      const i = items.find((e) => e.id === x.order_item_id)!;
      return { detail: { items: [`${fullName(i)} ${qtyText(x.qty)} ${i.stock_unit}`], method: METHOD_LABELS[method], from: x.method && METHOD_LABELS[x.method] } };
    });
  });

  /** 财务登记退款到账。一笔可以包含几个异常。 */
  app.post('/:id/refunds', async (req) => {
    storageOrFail(storage);
    const b = parse(refundSchema, req.body);
    const amount = toScaled(b.amount, 2);
    if (!amount) throw badRequest('到账金额请填大于 0 的数字，最多 2 位小数');
    if (b.refundedOn > todayCN()) throw badRequest('到账日期不能晚于今天。请在钱到账以后再登记');
    return change(req, 'refund', 'refund', async (trx, o, auth) => {
      const { items, exceptions } = await loadState(trx, o, true);
      const picked = [...new Set(b.exceptionIds)].map((n) => exceptions.find((x) => x.id === n));
      if (picked.some((x) => !x || x.method !== 'refund' || x.closed)) throw conflict('有的已经登记过退款，或者改成了别的处理方式，请刷新后再看');
      const xs = picked as typeof exceptions;
      const before = await trx.selectFrom('refunds').select(sql<string>`coalesce(sum(amount), 0)`.as('sum')).where('order_id', '=', o.id).where('voided_at', 'is', null).executeTakeFirstOrThrow();
      if (BigInt(before.sum) + amount > BigInt(o.total)) throw badRequest(`退款加起来不能超过这张单付的 ${yuan(o.total)} 元，请核对`);
      const r = await trx.insertInto('refunds').values({ order_id: o.id, amount: Number(amount), refunded_on: b.refundedOn, created_by: auth.userId }).executeTakeFirstOrThrow();
      const refundId = Number(r.insertId);
      await claimFiles(trx, b.fileIds, { type: REFUND_FILE, orderId: o.id, userId: auth.userId }, refundId);
      await trx.updateTable('order_exceptions').set({ refund_id: refundId }).where('id', 'in', xs.map((x) => x.id)).execute();
      const expected = refundFen(o, items, xs.map((x) => ({ itemId: x.order_item_id, quantity: x.qty })));
      return {
        detail: {
          refundId,
          amount: yuan(amount),
          expected: yuan(expected),
          refundedOn: b.refundedOn,
          items: xs.map((x) => {
            const i = items.find((e) => e.id === x.order_item_id)!;
            return `${fullName(i)} ${qtyText(x.qty)} ${i.stock_unit}`;
          }),
        },
      };
    });
  });

  app.post('/:id/refunds/:rid/void', async (req) => {
    const rid = idParam(req, 'rid');
    const { reason } = parse(z.object({ reason: required('作废原因', 200) }), req.body);
    return change(req, 'refund', 'void_refund', async (trx, o, auth) => {
      const r = await trx.selectFrom('refunds').selectAll().where('id', '=', rid).where('order_id', '=', o.id).forUpdate().executeTakeFirst();
      if (!r) throw notFound('找不到这笔退款');
      if (r.voided_at) throw conflict('这笔退款已经作废了，请刷新后再看');
      await trx.updateTable('refunds').set({ voided_by: auth.userId, voided_at: new Date(), void_reason: reason }).where('id', '=', rid).execute();
      await trx.updateTable('order_exceptions').set({ refund_id: null }).where('refund_id', '=', rid).execute();
      return { detail: { amount: yuan(r.amount), refundedOn: r.refunded_on, reason } };
    });
  });

  // ---------- 发票 ----------

  const invoiceCount = async (conn: Trx | DB, orderId: number) =>
    Number(
      (
        await conn
          .selectFrom('attachments')
          .select(sql<number>`count(*)`.as('n'))
          .where('owner_type', '=', INVOICE_FILE)
          .where('owner_id', '=', orderId)
          .where('voided_at', 'is', null)
          .executeTakeFirstOrThrow()
      ).n,
    );

  /** 勾选或取消"发票已全部上传"（D7） */
  app.post('/:id/invoices/complete', async (req) => {
    const { complete } = parse(z.object({ complete: z.boolean() }), req.body);
    return change(req, 'invoices', complete ? 'invoices_done' : 'invoices_undone', async (trx, o, auth) => {
      if (complete === (o.invoice_done_at !== null)) return null;
      if (complete && !(await invoiceCount(trx, o.id))) throw badRequest('还没有上传发票');
      await trx.updateTable('purchase_orders').set({ invoice_done_by: complete ? auth.userId : null, invoice_done_at: complete ? new Date() : null }).where('id', '=', o.id).execute();
      return { detail: {} };
    });
  });

  app.post('/:id/invoices/:fid/void', async (req) => {
    const fid = idParam(req, 'fid');
    return change(req, 'invoices', 'void_invoice', async (trx, o, auth) => {
      const r = await trx
        .updateTable('attachments')
        .set({ voided_by: auth.userId, voided_at: new Date() })
        .where('id', '=', fid)
        .where('owner_type', '=', INVOICE_FILE)
        .where('owner_id', '=', o.id)
        .where('voided_at', 'is', null)
        .executeTakeFirst();
      if (!Number(r.numUpdatedRows)) throw notFound('找不到这张发票');
      // 一张都没有了，就不能算传齐
      if (o.invoice_done_at && !(await invoiceCount(trx, o.id))) await trx.updateTable('purchase_orders').set({ invoice_done_by: null, invoice_done_at: null }).where('id', '=', o.id).execute();
      return { detail: { attachmentId: fid } };
    });
  });

  // ---------- 评分 ----------

  app.post('/:id/rating', async (req) => {
    const auth = requireUser(req);
    const b = parse(z.object({ stars: z.number('请点星打分').int().min(1, '请点星打分').max(5), comment: text('评价', 200).default('') }), req.body);
    await db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, idParam(req), auth);
      check(auth, o, 'rate');
      const old = await trx.selectFrom('supplier_ratings').select('id').where('order_id', '=', o.id).forShare().executeTakeFirst();
      if (old) throw conflict('这张单已经评过分了');
      await trx.insertInto('supplier_ratings').values({ order_id: o.id, supplier_id: o.supplier_id!, stars: b.stars, comment: b.comment || null, created_by: auth.userId }).execute();
      await log(trx, req, o, 'rate', null, { stars: b.stars });
    });
    return { ok: true };
  });

  // ---------- 上传：到货照片、退款凭证、发票 ----------

  const UPLOADS: Record<string, { can: Can; type: string; photoOnly?: boolean }> = {
    photos: { can: 'receive', type: PHOTO_FILE + PENDING, photoOnly: true },
    'refund-files': { can: 'refund', type: REFUND_FILE + PENDING },
    invoices: { can: 'invoices', type: INVOICE_FILE },
  };
  await app.register(async (sub) => {
    // 先核对权限再接收文件
    async function orderFor(req: FastifyRequest, can: Can): Promise<Order> {
      const auth = requireUser(req);
      storageOrFail(storage);
      const o = await db.selectFrom('purchase_orders').selectAll().where('id', '=', idParam(req)).where('deleted_at', 'is', null).executeTakeFirst();
      if (!o || !canView(auth, o)) throw notFound('找不到这张单');
      check(auth, o, can);
      return o;
    }
    sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE }, (_req, body, done) => done(null, body));
    for (const [path, u] of Object.entries(UPLOADS)) {
      sub.post(`/:id/${path}`, { bodyLimit: MAX_FILE, onRequest: async (req) => void (await orderFor(req, u.can)) }, async (req) => {
        const o = await orderFor(req, u.can);
        const fileId = await saveAttachment(db, storage, req, { type: u.type, id: o.id, userId: req.auth!.userId, photoOnly: u.photoOnly });
        if (u.type === INVOICE_FILE) await log(db, req, o, 'add_invoice', null, { attachmentId: fileId });
        return { id: fileId };
      });
    }
  });
}
