import ExcelJS from 'exceljs';
import { sql } from 'kysely';
import type { DB } from '../db/index.js';
import type { OrderStatus } from '../db/schema.js';
import { todayCN } from '../lib/dates.js';
import { EXPENSE_LABELS } from '../expenses/service.js';
import { badRequest } from '../lib/errors.js';
import { APPROVED_STATUSES } from '../materials/prices.js';
import { PAID, ORDER_STATUS_LABELS, UNRECEIVED, yuan } from '../orders/service.js';
import { awaitingFen, isAwaiting } from '../receiving/service.js';

// ---------- 按月份、项目、供应商统计 ----------

export interface Range {
  /** 2026-01；空的表示不限 */
  from: string | null;
  to: string | null;
}

export function parseRange(query: Record<string, string | undefined>): Range {
  const month = (v: string | undefined) => {
    if (!v) return null;
    if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(v)) throw badRequest('月份格式不对');
    return v;
  };
  const r = { from: month(query.from), to: month(query.to) };
  if (r.from && r.to && r.from > r.to) throw badRequest('开始月份不能晚于结束月份');
  return r;
}

/** 某个月第一天零点（北京时间） */
const monthStart = (m: string) => new Date(`${m}-01T00:00:00+08:00`);
function nextMonth(m: string): string {
  const [y, n] = m.split('-').map(Number) as [number, number];
  return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, '0')}`;
}

export interface StatOrder {
  id: number;
  orderNo: string;
  status: OrderStatus;
  summary: string;
  approvedOn: string;
  projectId: number;
  project: string;
  supplierId: number;
  supplier: string;
  creator: string;
  approved: bigint;
  paid: bigint;
  paidOn: string | null;
  refund: bigint;
  unreceived: bigint;
}

/**
 * 这段时间批准的采购单（D13）。撤回修改、作废的不算，付款和退款登记作废的也不算。
 * 汇总、导出都从这一份算，几张表的合计一定对得上。
 */
export async function statOrders(db: DB, range: Range): Promise<StatOrder[]> {
  let q = db
    .selectFrom('purchase_orders as o')
    .innerJoin('projects as p', 'p.id', 'o.project_id')
    .innerJoin('suppliers as s', 's.id', 'o.supplier_id')
    .innerJoin('users as u', 'u.id', 'o.created_by')
    .leftJoin('payments as y', 'y.active_order_id', 'o.id')
    .where('o.status', 'in', APPROVED_STATUSES)
    .where('o.approved_at', 'is not', null);
  if (range.from) q = q.where('o.approved_at', '>=', monthStart(range.from));
  if (range.to) q = q.where('o.approved_at', '<', monthStart(nextMonth(range.to)));
  const rows = await q
    .select(['o.id', 'o.order_no', 'o.status', 'o.summary', 'o.approved_at', 'o.approved_amount', 'o.project_id', 'p.name as project', 'o.supplier_id', 's.name as supplier', 'u.name as creator', 'y.amount as paid', 'y.paid_on'])
    .select(sql<string>`(select coalesce(sum(r.amount), 0) from refunds r where r.order_id = o.id and r.voided_at is null)`.as('refund'))
    .select(awaitingFen.as('awaiting'))
    .orderBy('o.approved_at', 'desc')
    .orderBy('o.id', 'desc')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    orderNo: r.order_no!,
    status: r.status,
    summary: r.summary,
    approvedOn: todayCN(r.approved_at!),
    projectId: r.project_id!,
    project: r.project,
    supplierId: r.supplier_id!,
    supplier: r.supplier,
    creator: r.creator,
    approved: BigInt(r.approved_amount ?? 0),
    paid: BigInt(r.paid ?? 0),
    paidOn: r.paid_on,
    refund: BigInt(r.refund),
    unreceived: UNRECEIVED.includes(r.status) ? BigInt(r.awaiting) : 0n,
  }));
}

export interface StatExpense {
  docNo: string;
  paidOn: string;
  type: string;
  kind: string;
  projectId: number | null;
  project: string;
  reason: string;
  creator: string;
  /** 退回来的是负数 */
  amount: bigint;
}
const KIND_LABELS = { pay: '付款', topup: '补付', refund: '退回' } as const;

/** 这段时间预支、垫付、应酬实际付出去的钱，按付款日期算；登记作废的不算，退回来的减掉 */
export async function statExpenses(db: DB, range: Range): Promise<StatExpense[]> {
  let q = db
    .selectFrom('expense_payments as y')
    .innerJoin('expenses as x', 'x.id', 'y.expense_id')
    .innerJoin('users as u', 'u.id', 'x.created_by')
    .leftJoin('projects as p', 'p.id', 'x.project_id')
    .where('y.voided_at', 'is', null);
  if (range.from) q = q.where('y.paid_on', '>=', `${range.from}-01`);
  if (range.to) q = q.where('y.paid_on', '<', `${nextMonth(range.to)}-01`);
  const rows = await q.select(['x.doc_no', 'x.type', 'x.reason', 'x.project_id', 'p.name as project', 'u.name as creator', 'y.kind', 'y.amount', 'y.paid_on']).orderBy('y.paid_on', 'desc').orderBy('y.id', 'desc').execute();
  return rows.map((r) => ({
    docNo: r.doc_no,
    paidOn: r.paid_on,
    type: EXPENSE_LABELS[r.type],
    kind: KIND_LABELS[r.kind],
    projectId: r.project_id,
    project: r.project ?? '没选项目',
    reason: r.reason,
    creator: r.creator,
    amount: r.kind === 'refund' ? -BigInt(r.amount) : BigInt(r.amount),
  }));
}

export interface Sum {
  orders: number;
  approved: bigint;
  paid: bigint;
  refund: bigint;
  unreceived: bigint;
  /** 预支、垫付、应酬；不分供应商 */
  expenses: bigint;
}
export interface Group extends Sum {
  /** 月份，或者项目、供应商的编号 */
  key: string;
  name: string;
}

const zero = (): Sum => ({ orders: 0, approved: 0n, paid: 0n, refund: 0n, unreceived: 0n, expenses: 0n });
function add(s: Sum, o: StatOrder) {
  s.orders += 1;
  s.approved += o.approved;
  s.paid += o.paid;
  s.refund += o.refund;
  s.unreceived += o.unreceived;
}

export type By = 'month' | 'project' | 'supplier';
const monthKey = (d: string): [string, string] => [d.slice(0, 7), `${Number(d.slice(0, 4))} 年 ${Number(d.slice(5, 7))} 月`];
const KEYS: Record<By, (o: StatOrder) => [string, string]> = {
  month: (o) => monthKey(o.approvedOn),
  project: (o) => [String(o.projectId), o.project],
  supplier: (o) => [String(o.supplierId), o.supplier],
};

export function groupBy(orders: StatOrder[], expenses: StatExpense[], by: By): Group[] {
  const map = new Map<string, Group>();
  const group = ([key, name]: [string, string]) => {
    let g = map.get(key);
    if (!g) map.set(key, (g = { key, name, ...zero() }));
    return g;
  };
  for (const o of orders) add(group(KEYS[by](o)), o);
  if (by !== 'supplier') for (const e of expenses) group(by === 'month' ? monthKey(e.paidOn) : [String(e.projectId ?? 'none'), e.project]).expenses += e.amount;
  const list = [...map.values()];
  // 月份从近到远；项目、供应商按金额从大到小
  return by === 'month' ? list.sort((a, b) => (a.key < b.key ? 1 : -1)) : list.sort((a, b) => (compare(b.approved, a.approved) || compare(b.expenses, a.expenses) || a.name.localeCompare(b.name)));
}

const compare = (a: bigint, b: bigint) => (a > b ? 1 : a < b ? -1 : 0);

export function total(orders: StatOrder[], expenses: StatExpense[]): Sum {
  const s = zero();
  for (const o of orders) add(s, o);
  for (const e of expenses) s.expenses += e.amount;
  return s;
}

export const sumJson = (s: Sum) => ({ orders: s.orders, approved: yuan(s.approved), paid: yuan(s.paid), refund: yuan(s.refund), unreceived: yuan(s.unreceived), expenses: yuan(s.expenses) });

export function rangeText(r: Range): string {
  if (!r.from && !r.to) return '全部时间';
  if (r.from === r.to) return r.from!;
  return `${r.from ?? '最早'} 到 ${r.to ?? '现在'}`;
}

// ---------- 导出 Excel ----------

const MONEY = '#,##0.00';
/** Excel 里的金额是给人看和求和的，换成元；系统里仍然按分存 */
const money = (fen: bigint) => Number(fen) / 100;

export async function buildReport(orders: StatOrder[], expenses: StatExpense[], range: Range): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const SUMS = [
    { header: '单数', key: 'orders', width: 8 },
    { header: '批准金额', key: 'approved', width: 16 },
    { header: '已付款', key: 'paid', width: 16 },
    { header: '退款', key: 'refund', width: 14 },
    { header: '已付款未到货', key: 'unreceived', width: 16 },
  ];
  const FEE = { header: '费用', key: 'expenses', width: 14 };
  const values = (s: Sum) => ({ orders: s.orders, approved: money(s.approved), paid: money(s.paid), refund: money(s.refund), unreceived: money(s.unreceived), expenses: money(s.expenses) });
  const finish = (ws: ExcelJS.Worksheet, sum: Record<string, unknown>) => {
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).eachCell((c) => (c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F4FF' } }));
    ws.addRow(sum).font = { bold: true };
    for (const k of ['approved', 'paid', 'refund', 'unreceived', 'expenses', 'fee']) if (ws.columns.some((c) => c.key === k)) ws.getColumn(k).numFmt = MONEY;
  };
  const all = total(orders, expenses);

  const about = wb.addWorksheet('说明');
  about.columns = [{ width: 18 }, { width: 80 }];
  about.addRow(['采购统计']).font = { bold: true, size: 16 };
  for (const line of [
    ['统计范围', rangeText(range)],
    ['导出日期', todayCN()],
    ['按什么日期算', '按审批通过的日期。后面的付款、退款、未到货，都是这些单到导出时为止的情况。'],
    ['批准金额', '含运费，已经减掉优惠。撤回修改和作废的单不算。'],
    ['已付款未到货', '还没到的数量 × 单价，减掉优惠，不含运费。'],
    ['费用', '预支、垫付、应酬实际付出去的钱，按付款日期算，退回来的已经减掉。没有算在"已付款"里，也不分供应商。预支、应酬还没报销的，按付出去的钱算。'],
    ['历史价格', '用 Excel 导入的历史价格不算在里面，这里只有在系统里批准的采购单。'],
  ])
    about.addRow(line);

  for (const [by, sheet, title, width] of [
    ['month', '按月份', '月份', 16],
    ['project', '按项目', '项目', 32],
    ['supplier', '按供应商', '供应商', 36],
  ] as const) {
    const ws = wb.addWorksheet(sheet, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = [{ header: title, key: 'name', width }, ...SUMS, ...(by === 'supplier' ? [] : [FEE])];
    for (const g of groupBy(orders, expenses, by)) ws.addRow({ name: g.name, ...values(g) });
    finish(ws, { name: '合计', ...values(all) });
  }

  const ws = wb.addWorksheet('采购单明细', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [
    { header: '单号', key: 'no', width: 17 },
    { header: '批准日期', key: 'date', width: 12 },
    { header: '项目', key: 'project', width: 28 },
    { header: '供应商', key: 'supplier', width: 32 },
    { header: '采购内容', key: 'summary', width: 40 },
    { header: '提交人', key: 'creator', width: 10 },
    { header: '状态', key: 'status', width: 12 },
    { header: '批准金额', key: 'approved', width: 16 },
    { header: '付款日期', key: 'paidOn', width: 12 },
    { header: '已付款', key: 'paid', width: 16 },
    { header: '退款', key: 'refund', width: 14 },
    { header: '已付款未到货', key: 'unreceived', width: 16 },
  ];
  for (const o of orders) {
    ws.addRow({
      no: o.orderNo,
      date: o.approvedOn,
      project: o.project,
      supplier: o.supplier,
      summary: o.summary,
      creator: o.creator,
      status: ORDER_STATUS_LABELS[o.status],
      approved: money(o.approved),
      paidOn: o.paidOn ?? '',
      paid: money(o.paid),
      refund: money(o.refund),
      unreceived: money(o.unreceived),
    });
  }
  const { orders: _, expenses: __, ...sums } = values(all);
  finish(ws, { no: '合计', ...sums });

  const fee = wb.addWorksheet('费用明细', { views: [{ state: 'frozen', ySplit: 1 }] });
  fee.columns = [
    { header: '单号', key: 'no', width: 17 },
    { header: '付款日期', key: 'date', width: 12 },
    { header: '种类', key: 'type', width: 8 },
    { header: '项目', key: 'project', width: 28 },
    { header: '事由', key: 'reason', width: 40 },
    { header: '申请人', key: 'creator', width: 10 },
    { header: '付款或退回', key: 'kind', width: 12 },
    { header: '金额', key: 'fee', width: 14 },
  ];
  for (const e of expenses) fee.addRow({ no: e.docNo, date: e.paidOn, type: e.type, project: e.project, reason: e.reason, creator: e.creator, kind: e.kind, fee: money(e.amount) });
  finish(fee, { no: '合计', fee: money(all.expenses) });
  return Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

// ---------- 供应商合作统计 ----------

/** 百分比，1 位小数，只舍不入：差一点也不会显示成 100% */
export function percent(part: bigint, whole: bigint): string | null {
  if (whole <= 0n) return null;
  const v = (part * 1000n) / whole;
  return `${v / 10n}${v % 10n ? `.${v % 10n}` : ''}`;
}

export async function supplierStats(db: DB, supplierId: number) {
  const mine = () => db.selectFrom('purchase_orders as o').where('o.supplier_id', '=', supplierId);
  const today = todayCN();
  const [sum, refund, late, arrived, quality, stars, comments] = await Promise.all([
    mine()
      .where('o.status', 'in', APPROVED_STATUSES)
      .select([
        sql<number>`count(*)`.as('n'),
        sql<string>`coalesce(sum(o.approved_amount), 0)`.as('amount'),
        sql<string>`coalesce(sum(if(o.status in (${sql.join(UNRECEIVED)}), ${awaitingFen}, 0)), 0)`.as('unreceived'),
      ])
      .executeTakeFirstOrThrow(),
    mine().innerJoin('refunds as r', 'r.order_id', 'o.id').where('r.voided_at', 'is', null).select(sql<string>`coalesce(sum(r.amount), 0)`.as('amount')).executeTakeFirstOrThrow(),
    // 过了预计到货日还没到齐的，也算不准时
    mine().where('o.status', 'in', UNRECEIVED).where(isAwaiting).where('o.expected_on', '<', today).select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow(),
    // 到齐的单：看最后一批（D11）
    mine()
      .where('o.status', 'in', PAID)
      .where(sql<boolean>`not ${isAwaiting}`)
      .innerJoin('deliveries as d', 'd.order_id', 'o.id')
      .where(sql<boolean>`d.id = (select x.id from deliveries x where x.order_id = o.id and x.voided_at is null order by x.delivered_on desc, x.id desc limit 1)`)
      .where('d.expected_on', 'is not', null)
      .select([sql<number>`count(*)`.as('n'), sql<number>`coalesce(sum(d.delivered_on <= d.expected_on), 0)`.as('ok')])
      .executeTakeFirstOrThrow(),
    // 合格数量的金额 ÷ 实收数量的金额（D11）
    mine()
      .innerJoin('deliveries as d', 'd.order_id', 'o.id')
      .innerJoin('delivery_items as x', 'x.delivery_id', 'd.id')
      .innerJoin('purchase_order_items as i', 'i.id', 'x.order_item_id')
      .where('d.voided_at', 'is', null)
      .select([
        sql<string>`coalesce(round(sum(i.amount * x.received / i.quantity)), 0)`.as('received'),
        sql<string>`coalesce(round(sum(i.amount * x.accepted / i.quantity)), 0)`.as('accepted'),
      ])
      .executeTakeFirstOrThrow(),
    db.selectFrom('supplier_ratings').where('supplier_id', '=', supplierId).select([sql<number>`count(*)`.as('n'), sql<string | null>`round(avg(stars), 1)`.as('avg')]).executeTakeFirstOrThrow(),
    db
      .selectFrom('supplier_ratings as r')
      .innerJoin('purchase_orders as o', 'o.id', 'r.order_id')
      .innerJoin('users as u', 'u.id', 'r.created_by')
      .where('r.supplier_id', '=', supplierId)
      .select(['r.id', 'r.stars', 'r.comment', 'r.created_at', 'u.name as user', 'o.order_no'])
      .orderBy('r.id', 'desc')
      .limit(20)
      .execute(),
  ]);
  const checked = Number(arrived.n) + Number(late.n);
  return {
    orders: Number(sum.n),
    amount: yuan(BigInt(sum.amount)),
    refund: yuan(BigInt(refund.amount)),
    unreceived: yuan(BigInt(sum.unreceived)),
    onTime: { rate: percent(BigInt(arrived.ok), BigInt(checked)), orders: checked },
    quality: percent(BigInt(quality.accepted), BigInt(quality.received)),
    rating: { average: stars.avg === null ? null : String(Number(stars.avg)), count: Number(stars.n) },
    comments: comments.map((c) => ({ id: c.id, stars: c.stars, comment: c.comment, user: c.user, orderNo: c.order_no, createdAt: c.created_at })),
  };
}
