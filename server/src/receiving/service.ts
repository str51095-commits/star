import { sql, type RawBuilder, type Selectable, type SqlBool, type Transaction } from 'kysely';
import type { AuthInfo } from '../auth/session.js';
import type { Database, ExceptionMethod, OrderExceptionsTable, OrderStatus, PurchaseOrderItemsTable, PurchaseOrdersTable } from '../db/schema.js';
import { daysUntil, todayCN } from '../lib/dates.js';
import { divRound } from '../lib/decimal.js';
import { badRequest } from '../lib/errors.js';
import type { Conn } from '../materials/service.js';
import { canViewAll, PAID, UNRECEIVED, yuan, type OrderHead } from '../orders/service.js';
import { canSeeAccount } from '../payments/service.js';
import { qty, qtyText } from '../stock/service.js';

export const PHOTO_FILE = 'delivery_photo';
export const REFUND_FILE = 'refund_receipt';
export const INVOICE_FILE = 'order_invoice';
/** 先传上来、还没提交的：提交时才归到验收或退款下面 */
export const PENDING = '_new';

export const METHOD_LABELS: Record<ExceptionMethod, string> = { resend: '补货', exchange: '换货', refund: '退款' };
export const EXCEPTION_LABELS = { rejected: '不合格', short: '数量不足' } as const;

type Order = Selectable<PurchaseOrdersTable>;
type Item = Selectable<PurchaseOrderItemsTable>;
type Exception = Selectable<OrderExceptionsTable>;

// ---------- 还没到的数量和金额 ----------

/** 外层查询里的 o 还有没有货要等（用在 purchase_orders as o 的查询里） */
export const isAwaiting: RawBuilder<SqlBool> = sql<SqlBool>`exists (select 1 from purchase_order_items i where i.order_id = o.id and i.version = o.version and i.settled < i.quantity)`;
/** 有没处理完的到货异常 */
export const hasOpenException: RawBuilder<SqlBool> = sql<SqlBool>`exists (select 1 from order_exceptions x where x.order_id = o.id and x.closed_at is null and x.voided_at is null)`;
/** 已付款未到货金额（分）：没到的数量 × 单价，优惠按比例减，不含运费（D10） */
export const awaitingFen: RawBuilder<string> = sql<string>`(
  select coalesce(round(sum(i.amount * (i.quantity - i.settled) / i.quantity) * (sum(i.amount) - o.discount) / nullif(sum(i.amount), 0)), 0)
  from purchase_order_items i where i.order_id = o.id and i.version = o.version)`;

export const overdueDays = (o: { status: OrderStatus; expected_on: string | null }, awaiting: boolean) =>
  awaiting && UNRECEIVED.includes(o.status) && o.expected_on ? Math.max(0, -daysUntil(o.expected_on, todayCN())) : 0;

/** 几个异常一起退款时，默认退多少钱：数量 × 单价，优惠按比例减（D9） */
export function refundFen(o: Pick<Order, 'discount'>, items: Item[], parts: Array<{ itemId: number; quantity: bigint }>): bigint {
  const goods = items.reduce((a, i) => a + BigInt(i.amount), 0n);
  if (!goods) return 0n;
  // 先都放大 1000 倍加起来，最后只四舍五入一次
  const sum = parts.reduce((a, p) => {
    const i = items.find((x) => x.id === p.itemId)!;
    return a + (BigInt(i.amount) * p.quantity * 1000n) / qty(i.quantity);
  }, 0n);
  return divRound(sum * (goods - BigInt(o.discount)), goods * 1000n);
}

// ---------- 每种物资、每个异常现在到哪一步 ----------

export interface ExceptionState extends Exception {
  qty: bigint;
  /** 补货、换货的还差多少没补到 */
  left: bigint;
  /** 赠送的没付过钱，选退款就直接结束，不用财务登记 */
  free: boolean;
  closed: boolean;
}
export interface ItemState extends Item {
  ordered: bigint;
  receivedQty: bigint;
  acceptedQty: bigint;
  /** 不用再等的 */
  settledQty: bigint;
  /** 还没到的（包括等着补的） */
  awaiting: bigint;
  /** 其中没登记过异常的，可以登记"数量不足" */
  plain: bigint;
}

export async function orderItems(conn: Conn, o: Pick<Order, 'id' | 'version'>, lock = false): Promise<Item[]> {
  const q = conn.selectFrom('purchase_order_items').selectAll().where('order_id', '=', o.id).where('version', '=', o.version).orderBy('line_no');
  return (lock ? q.forUpdate() : q).execute();
}

/**
 * 全部从验收记录和异常重新算，不在旧数字上加减，作废一批以后也不会算错。
 * 每种物资：还没到的 = 数量 − 合格入库 − 退款的（或还没定怎么处理的）。
 * 到的货先算原来没到的，再算补货、换货的；补货里先登记的先补上。
 */
export function computeState(
  items: Item[],
  received: Map<number, { received: bigint; accepted: bigint }>,
  exceptions: Exception[],
): { items: ItemState[]; exceptions: ExceptionState[] } {
  const out: ExceptionState[] = [];
  const states = items.map((i) => {
    const ordered = qty(i.quantity);
    const got = received.get(i.id) ?? { received: 0n, accepted: 0n };
    const mine = exceptions.filter((x) => x.order_item_id === i.id && !x.voided_at).map((x) => ({ ...x, qty: qty(x.quantity) }));
    const coming = mine.filter((x) => x.method === 'resend' || x.method === 'exchange');
    const settledQty = got.accepted + mine.reduce((a, x) => (coming.includes(x) ? a : a + x.qty), 0n);
    const awaiting = ordered - settledQty;
    let rest = awaiting;
    const left = new Map<number, bigint>();
    for (const x of [...coming].reverse()) {
      const n = rest < x.qty ? rest : x.qty;
      left.set(x.id, n);
      rest -= n;
    }
    for (const x of mine) {
      const free = i.amount === 0;
      const l = left.get(x.id) ?? 0n;
      const closed = x.method === 'refund' ? free || x.refund_id !== null : x.method !== null && l === 0n;
      out.push({ ...x, left: l, free, closed });
    }
    // 补到一半的，剩下的也可以改登记成数量不足；一点都没补的，直接改处理方式
    const untouched = coming.reduce((a, x) => (left.get(x.id) === x.qty ? a + x.qty : a), 0n);
    return { ...i, ordered, receivedQty: got.received, acceptedQty: got.accepted, settledQty, awaiting, plain: awaiting - untouched };
  });
  return { items: states, exceptions: out.sort((a, b) => a.id - b.id) };
}

export async function loadState(conn: Conn, o: Pick<Order, 'id' | 'version'>, lock = false) {
  const items = await orderItems(conn, o, lock);
  const sums = conn
    .selectFrom('delivery_items as i')
    .innerJoin('deliveries as d', 'd.id', 'i.delivery_id')
    .select(['i.order_item_id', 'i.received', 'i.accepted'])
    .where('d.order_id', '=', o.id)
    .where('d.voided_at', 'is', null);
  const received = new Map<number, { received: bigint; accepted: bigint }>();
  for (const r of await (lock ? sums.forShare() : sums).execute()) {
    const s = received.get(r.order_item_id) ?? { received: 0n, accepted: 0n };
    received.set(r.order_item_id, { received: s.received + qty(r.received), accepted: s.accepted + qty(r.accepted) });
  }
  const x = conn.selectFrom('order_exceptions').selectAll().where('order_id', '=', o.id).where('voided_at', 'is', null).orderBy('id');
  return { ...computeState(items, received, await (lock ? x.forUpdate() : x).execute()), started: received.size > 0 };
}

/** 验收、异常、退款、发票有变化以后都调用：更新数量、异常进度和单据状态。返回新状态。 */
export async function settle(trx: Transaction<Database>, o: Order): Promise<OrderStatus> {
  const now = new Date();
  const s = await loadState(trx, o, true);
  for (const i of s.items) {
    if (i.awaiting < 0n) throw new Error(`单据 ${o.order_no} 的第 ${i.line_no} 行到货数量超过了采购数量`);
    if (i.receivedQty !== qty(i.received) || i.acceptedQty !== qty(i.accepted) || i.settledQty !== qty(i.settled)) {
      await trx
        .updateTable('purchase_order_items')
        .set({ received: qtyText(i.receivedQty), accepted: qtyText(i.acceptedQty), settled: qtyText(i.settledQty) })
        .where('id', '=', i.id)
        .execute();
    }
  }
  for (const x of s.exceptions) {
    if (x.closed !== (x.closed_at !== null)) await trx.updateTable('order_exceptions').set({ closed_at: x.closed ? now : null }).where('id', '=', x.id).execute();
  }
  const finished = s.items.every((i) => i.awaiting === 0n) && s.exceptions.every((x) => x.closed);
  // 一件都没收、全部退款的，没有发票可传
  const nothing = s.items.every((i) => i.acceptedQty === 0n);
  const status: OrderStatus = !finished ? (s.started ? 'partial' : 'to_receive') : o.invoice_done_at || nothing ? 'done' : 'to_invoice';
  await trx
    .updateTable('purchase_orders')
    .set({ status, done_at: status === 'done' ? (o.done_at ?? now) : null, rev: o.rev + 1 })
    .where('id', '=', o.id)
    .execute();
  return status;
}

/** 把先传上来的照片、凭证归到验收或退款下面。只认自己为这张单传的。 */
export async function claimFiles(trx: Transaction<Database>, ids: number[], from: { type: string; orderId: number; userId: number }, toId: number): Promise<void> {
  const unique = [...new Set(ids)];
  const r = await trx
    .updateTable('attachments')
    .set({ owner_type: from.type, owner_id: toId })
    .where('id', 'in', unique)
    .where('owner_type', '=', from.type + PENDING)
    .where('owner_id', '=', from.orderId)
    .where('uploaded_by', '=', from.userId)
    .where('voided_at', 'is', null)
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) !== unique.length) throw badRequest('有文件没有传好，请去掉后重新选择');
}

/** 发票上有供应商的收款账号，只当仓管的不能看（B2） */
export const canSeeInvoice = (auth: AuthInfo, o: OrderHead) => canViewAll(auth) || o.created_by === auth.userId || o.submitted_by === auth.userId;

// ---------- 单据详情里的到货部分 ----------

const nameOf = (i: { name: string; spec: string }) => [i.name, i.spec].filter(Boolean).join(' ');

export async function receivingOf(db: Conn, auth: AuthInfo, o: Order) {
  if (!PAID.includes(o.status)) return null;
  const s = await loadState(db, o);
  const byId = new Map(s.items.map((i) => [i.id, i]));
  const [deliveries, lines, docs, refunds, rating, invoiceBy] = await Promise.all([
    db
      .selectFrom('deliveries as d')
      .innerJoin('users as u', 'u.id', 'd.created_by')
      .leftJoin('users as v', 'v.id', 'd.voided_by')
      .selectAll('d')
      .select(['u.name as by', 'v.name as voider'])
      .where('d.order_id', '=', o.id)
      .orderBy('d.batch_no')
      .execute(),
    db
      .selectFrom('delivery_items as i')
      .innerJoin('deliveries as d', 'd.id', 'i.delivery_id')
      .selectAll('i')
      .where('d.order_id', '=', o.id)
      .orderBy('i.id')
      .execute(),
    db
      .selectFrom('stock_docs as k')
      .innerJoin('deliveries as d', 'd.id', 'k.delivery_id')
      .select(['k.delivery_id', 'k.doc_no', 'k.type', 'k.reversal_of'])
      .where('d.order_id', '=', o.id)
      .orderBy('k.id')
      .execute(),
    db
      .selectFrom('refunds as r')
      .innerJoin('users as u', 'u.id', 'r.created_by')
      .leftJoin('users as v', 'v.id', 'r.voided_by')
      .selectAll('r')
      .select(['u.name as by', 'v.name as voider'])
      .where('r.order_id', '=', o.id)
      .orderBy('r.id')
      .execute(),
    db.selectFrom('supplier_ratings').select(['stars', 'comment', 'created_at']).where('order_id', '=', o.id).executeTakeFirst(),
    o.invoice_done_by ? db.selectFrom('users').select('name').where('id', '=', o.invoice_done_by).executeTakeFirst() : undefined,
  ]);
  const owners = [
    [PHOTO_FILE, deliveries.map((d) => d.id)],
    [REFUND_FILE, refunds.map((r) => r.id)],
    [INVOICE_FILE, [o.id]],
  ] as const;
  const files = await db
    .selectFrom('attachments')
    .select(['id', 'owner_type', 'owner_id', 'file_name', 'mime', 'size'])
    .where((eb) => eb.or(owners.filter(([, ids]) => ids.length).map(([type, ids]) => eb.and([eb('owner_type', '=', type), eb('owner_id', 'in', ids)]))))
    .where('voided_at', 'is', null)
    .orderBy('id')
    .execute();
  const filesOf = (type: string, id: number) => files.filter((f) => f.owner_type === type && f.owner_id === id).map((f) => ({ id: f.id, name: f.file_name, mime: f.mime, size: f.size }));
  const voided = (r: { voided_at: Date | null; voider: string | null; void_reason: string | null }) => (r.voided_at ? { by: r.voider, at: r.voided_at, reason: r.void_reason } : null);
  const invoices = filesOf(INVOICE_FILE, o.id);
  return {
    overdueDays: overdueDays(o, s.items.some((i) => i.awaiting > 0n)),
    items: s.items.map((i) => ({
      id: i.id,
      name: i.name,
      spec: i.spec,
      unit: i.stock_unit,
      quantity: qtyText(i.ordered),
      accepted: qtyText(i.acceptedQty),
      awaiting: qtyText(i.awaiting),
      canShort: qtyText(i.plain),
    })),
    deliveries: deliveries.map((d) => ({
      id: d.id,
      batchNo: d.batch_no,
      on: d.delivered_on,
      type: d.delivery_type,
      remark: d.remark,
      by: d.by,
      at: d.created_at,
      voided: voided(d),
      items: lines
        .filter((l) => l.delivery_id === d.id)
        .map((l) => ({ name: nameOf(byId.get(l.order_item_id)!), unit: byId.get(l.order_item_id)!.stock_unit, received: qtyText(qty(l.received)), accepted: qtyText(qty(l.accepted)), reason: l.reason })),
      photos: filesOf(PHOTO_FILE, d.id),
      docs: docs.filter((k) => k.delivery_id === d.id && !k.reversal_of).map((k) => ({ no: k.doc_no, type: k.type })),
    })),
    exceptions: s.exceptions.map((x) => {
      const i = byId.get(x.order_item_id)!;
      return {
        id: x.id,
        itemId: x.order_item_id,
        type: x.type,
        typeLabel: EXCEPTION_LABELS[x.type],
        name: nameOf(i),
        unit: i.stock_unit,
        quantity: qtyText(x.qty),
        note: x.note,
        method: x.method,
        methodLabel: x.method && METHOD_LABELS[x.method],
        closed: x.closed,
        left: qtyText(x.left),
        free: x.free,
        refundId: x.refund_id,
        /** 还没处理完、也没补到一部分的，可以换一种处理方式 */
        canChange: !x.closed && (x.method === null || x.method === 'refund' || x.left === x.qty),
        refundDue: x.method === 'refund' && !x.closed,
        amount: yuan(refundFen(o, s.items, [{ itemId: x.order_item_id, quantity: x.qty }])),
      };
    }),
    refunds: refunds.map((r) => ({
      id: r.id,
      amount: yuan(r.amount),
      on: r.refunded_on,
      by: r.by,
      at: r.created_at,
      voided: voided(r),
      fileCount: filesOf(REFUND_FILE, r.id).length,
      // 凭证上有银行账号，和付款回单一样处理
      files: canSeeAccount(auth) ? filesOf(REFUND_FILE, r.id) : null,
    })),
    invoices: canSeeInvoice(auth, o) ? invoices : null,
    invoiceCount: invoices.length,
    invoiceDone: o.invoice_done_at ? { by: invoiceBy?.name ?? '', at: o.invoice_done_at } : null,
    doneAt: o.done_at,
    rating: rating ? { stars: rating.stars, comment: rating.comment, at: rating.created_at } : null,
  };
}
