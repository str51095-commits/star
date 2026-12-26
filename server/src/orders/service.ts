import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import { hasRole, owns } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import type { Database, OrderContent, OrderStatus, PurchaseOrdersTable, SupplierStatus } from '../db/schema.js';
import { todayCN } from '../lib/dates.js';
import { divRound, fromScaled, toScaled, trimDecimal } from '../lib/decimal.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { cleanText } from '../lib/text.js';
import { pricePoints, type PricePoint } from '../materials/prices.js';
import { priceStats, type Conn } from '../materials/service.js';

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  draft: '草稿',
  to_fill: '待补充',
  pending: '待审批',
  rejected: '已驳回',
  to_pay: '待付款',
  revising: '修改中',
  to_receive: '待到货',
  partial: '部分到货',
  to_invoice: '待补发票',
  done: '已完成',
  voided: '已作废',
};
/** 正在填写、内容放在 draft 里的状态 */
const EDITING: OrderStatus[] = ['draft', 'to_fill', 'rejected', 'revising'];
/** 已付款以后的状态 */
export const PAID: OrderStatus[] = ['to_receive', 'partial', 'to_invoice', 'done'];
/** 付过款、货还没到齐（或者异常还没处理完）的 */
export const UNRECEIVED: OrderStatus[] = ['to_receive', 'partial'];
/** 还能作废的状态（付款前） */
const VOIDABLE: OrderStatus[] = ['to_fill', 'pending', 'rejected', 'to_pay', 'revising'];
/** 仓管能看到的：已付款、等待到货以及之后的（B2） */
export const WAREHOUSE_STATUSES = PAID;

export const isEditing = (s: OrderStatus) => EDITING.includes(s);

// ---------- 权限 ----------

export interface OrderHead {
  status: OrderStatus;
  created_by: number;
  submitted_by: number | null;
  project_id: number | null;
}

export function canViewAll(auth: AuthInfo): boolean {
  return hasRole(auth, 'gm', 'buyer', 'finance', 'admin');
}

export function canView(auth: AuthInfo, o: OrderHead): boolean {
  if (o.created_by === auth.userId) return true;
  if (o.status === 'draft') return false;
  if (o.submitted_by === auth.userId || canViewAll(auth)) return true;
  // 项目经理：自己项目的单（D36、D42）
  if (o.project_id !== null && auth.managed.includes(o.project_id)) return true;
  return hasRole(auth, 'warehouse') && WAREHOUSE_STATUSES.includes(o.status);
}

/** 合同、报价单、发票上印着收款账号：仓管和项目经理不能看，除非是自己提交的单 */
export const canSeePapers = (auth: AuthInfo, o: Pick<OrderHead, 'created_by' | 'submitted_by'>) => canViewAll(auth) || o.created_by === auth.userId || o.submitted_by === auth.userId;

export function permissions(auth: AuthInfo, o: OrderHead) {
  const self = o.created_by === auth.userId;
  /** 提交人停用以后，总经理和管理员接着办 */
  const mine = owns(auth, o.created_by);
  const buyer = hasRole(auth, 'buyer');
  const gm = hasRole(auth, 'gm');
  const edit =
    (o.status === 'draft' && self) ||
    (o.status === 'to_fill' && buyer) ||
    (o.status === 'rejected' && (mine || o.submitted_by === auth.userId)) ||
    (o.status === 'revising' && (mine || buyer));
  const selfSubmitted = self || o.submitted_by === auth.userId;
  return {
    edit,
    handoff: o.status === 'draft' && self,
    remove: o.status === 'draft' && self,
    /** 总经理和管理员可以批自己提交的单，其他人都不能审批 */
    approve: o.status === 'pending' && gm,
    /** 待审批：谁提交的谁能撤回；已批准、还没付款：提交人或采购员撤回，要重新审批（B8） */
    revise: (o.status === 'pending' && selfSubmitted) || (o.status === 'to_pay' && (mine || buyer)),
    void: VOIDABLE.includes(o.status) && (mine || gm),
    delivery: (o.status === 'pending' || o.status === 'to_pay' || (PAID.includes(o.status) && o.status !== 'done')) && (mine || buyer),
    files: o.status !== 'done' && o.status !== 'voided' && (self || ((mine || buyer) && o.status !== 'draft')),
    copy: o.status !== 'draft',
    pay: o.status === 'to_pay' && hasRole(auth, 'finance'),
    /** 登记错了可以作废重来；开始验收以后不行 */
    voidPayment: o.status === 'to_receive' && hasRole(auth, 'finance'),
    receipts: PAID.includes(o.status) && hasRole(auth, 'finance'),
    /** 谁买的谁验收，仓管可以代为验收（B1） */
    receive: UNRECEIVED.includes(o.status) && (mine || hasRole(auth, 'warehouse')),
    voidDelivery: PAID.includes(o.status) && (mine || hasRole(auth, 'warehouse')),
    exceptions: PAID.includes(o.status) && (mine || buyer),
    refund: PAID.includes(o.status) && hasRole(auth, 'finance'),
    invoices: PAID.includes(o.status) && (mine || buyer || hasRole(auth, 'finance')),
    rate: o.status === 'done' && self,
  };
}

// ---------- 填写的内容 ----------

const short = (label: string, max: number) =>
  z
    .string()
    .transform(cleanText)
    .pipe(z.string().max(max, `${label}最多 ${max} 个字`));
const idOrNull = z.number().int().positive().max(4294967295).nullable();

/** 自动保存时只检查类型和长度，没填完也能存 */
export const contentSchema = z.object({
  projectId: idOrNull,
  supplierId: idOrNull,
  items: z
    .array(
      z.object({
        materialId: z.number().int().positive().max(4294967295),
        unitPrice: short('单价', 30),
        quantity: short('数量', 30),
        unitKey: short('单位', 60).default(''),
      }),
    )
    .max(50, '一张单最多 50 种物资'),
  freight: short('运费', 30),
  // 更新前就打开着的网页不会传这一项
  discount: short('优惠', 30).default('0'),
  expectedOn: z.iso.date('预计到货日不正确').nullable(),
  deliveryType: z.enum(['warehouse', 'site']),
  address: short('收货地点', 200),
  receiver: short('收货人', 50),
  remark: short('备注', 500),
  urgent: z.boolean(),
  urgentReason: short('加急原因', 200),
});

export function emptyContent(): OrderContent {
  return {
    projectId: null,
    supplierId: null,
    items: [],
    freight: '0',
    discount: '0',
    expectedOn: null,
    deliveryType: 'warehouse',
    address: '',
    receiver: '',
    remark: '',
    urgent: false,
    urgentReason: '',
  };
}

export interface MaterialInfo {
  id: number;
  name: string;
  spec: string;
  priceUnit: string;
  stockUnit: string;
  unitsPerStock: string;
}
export const unitKeyOf = (m: { priceUnit: string; stockUnit: string; unitsPerStock: string }) => `${m.priceUnit}|${m.stockUnit}|${m.unitsPerStock}`;
export const fullName = (m: { name: string; spec: string }) => [m.name, m.spec].filter(Boolean).join(' ');

export interface Resolved {
  content: OrderContent;
  project: { id: number; name: string; status: 'active' | 'ended' } | null;
  supplier: { id: number; name: string; status: SupplierStatus } | null;
  /** 和 content.items 一一对应 */
  materials: MaterialInfo[];
}

/** 把编号换成现在的项目、供应商、物资；已经合并的物资换成保留的那条 */
export async function resolveContent(db: Conn, c: OrderContent, lock = false): Promise<Resolved> {
  const project = c.projectId
    ? ((await db.selectFrom('projects').select(['id', 'name', 'status']).where('id', '=', c.projectId).executeTakeFirst()) ?? null)
    : null;
  const supplier = c.supplierId
    ? ((await db.selectFrom('suppliers').select(['id', 'name', 'status']).where('id', '=', c.supplierId).executeTakeFirst()) ?? null)
    : null;
  const load = async (ids: number[]) => {
    if (!ids.length) return [];
    // 提交时锁住物资，免得一边提交一边被人改单位或合并
    let q = db.selectFrom('materials').selectAll().where('id', 'in', ids).orderBy('id');
    if (lock) q = q.forShare();
    return q.execute();
  };
  const rows = new Map((await load([...new Set(c.items.map((i) => i.materialId))])).map((m) => [m.id, m]));
  const targets = [...rows.values()].filter((m) => m.merged_into && !rows.has(m.merged_into)).map((m) => m.merged_into!);
  for (const m of await load([...new Set(targets)])) rows.set(m.id, m);

  const items: OrderContent['items'] = [];
  const materials: MaterialInfo[] = [];
  for (const i of c.items) {
    const own = rows.get(i.materialId);
    const m = own?.merged_into ? rows.get(own.merged_into) : own;
    if (!m) continue;
    items.push({ ...i, materialId: m.id });
    materials.push({ id: m.id, name: m.name, spec: m.spec, priceUnit: m.price_unit, stockUnit: m.stock_unit, unitsPerStock: trimDecimal(m.units_per_stock) });
  }
  return { content: { ...c, projectId: project?.id ?? null, supplierId: supplier?.id ?? null, items }, project, supplier, materials };
}

// ---------- 金额 ----------

/** 小计（分）= 单价 × 数量 × 换算，四舍五入到分（D2）。单价 6 位、数量 3 位、换算 6 位小数，全程整数。 */
export function lineAmount(price: bigint, quantity: bigint, factor: bigint): bigint {
  return divRound(price * quantity * factor, 10n ** 13n);
}
export const yuan = (fen: number | bigint) => fromScaled(BigInt(fen), 2, 2);
/** 一张单最多 100 亿元，填错多打了几个 0 时能拦住 */
const MAX_TOTAL = 10n ** 12n;

interface Line {
  price: bigint | null;
  quantity: bigint | null;
  factor: bigint;
  amount: bigint | null;
}
function lineOf(i: OrderContent['items'][number], m: MaterialInfo): Line {
  const price = toScaled(i.unitPrice, 6);
  const quantity = toScaled(i.quantity, 3);
  const factor = toScaled(m.unitsPerStock, 6)!;
  return { price, quantity, factor, amount: price !== null && quantity !== null ? lineAmount(price, quantity, factor) : null };
}

/** 没填完时也能算的合计，给列表显示用 */
export function draftTotals(r: Resolved): { lines: Line[]; freight: bigint; discount: bigint; total: bigint } {
  const lines = r.content.items.map((i, n) => lineOf(i, r.materials[n]!));
  const freight = toScaled(r.content.freight || '0', 2) ?? 0n;
  const discount = toScaled(r.content.discount || '0', 2) ?? 0n;
  const total = lines.reduce((a, l) => a + (l.amount ?? 0n), freight) - discount;
  return { lines, freight, discount, total: total > 0n ? total : 0n };
}

export function summaryOf(items: Array<{ name: string; quantity: string; stockUnit: string }>): string {
  const f = items[0];
  if (!f) return '';
  const qty = f.quantity ? ` ${f.quantity} ${f.stockUnit}` : '';
  return `${f.name}${qty}${items.length > 1 ? ` 等 ${items.length} 项` : ''}`.slice(0, 300);
}

/** 草稿存进采购单时，顺便更新列表要显示的几项 */
export function headerOf(r: Resolved) {
  const c = r.content;
  const { freight, discount, total } = draftTotals(r);
  const cap = (v: bigint) => Number(v > MAX_TOTAL ? MAX_TOTAL : v);
  return {
    project_id: c.projectId,
    supplier_id: c.supplierId,
    summary: summaryOf(c.items.map((i, n) => ({ name: r.materials[n]!.name, quantity: i.quantity, stockUnit: r.materials[n]!.stockUnit }))),
    freight: cap(freight),
    discount: cap(discount),
    total: cap(total),
    urgent: c.urgent ? 1 : 0,
    urgent_reason: c.urgent ? c.urgentReason || null : null,
    expected_on: c.expectedOn,
    delivery_type: c.deliveryType,
    address: c.address || null,
    receiver: c.receiver || null,
    remark: c.remark || null,
  };
}

export interface CheckedLine extends MaterialInfo {
  quantity: bigint;
  price: bigint;
  /** 9 位小数 */
  priceQuantity: bigint;
  amount: bigint;
}

function checkItems(r: Resolved, original: OrderContent): void {
  if (original.items.length !== r.content.items.length) throw badRequest('有一种物资在物资库里找不到了，请重新选择');
  if (!r.content.items.length) throw badRequest('请至少选一种物资');
  const seen = new Map<number, number>();
  r.content.items.forEach((i, n) => {
    const m = r.materials[n]!;
    const label = `第 ${n + 1} 种物资"${fullName(m)}"`;
    const before = seen.get(m.id);
    if (before !== undefined) throw badRequest(`第 ${before + 1} 种和第 ${n + 1} 种是同一种物资，请合成一行`);
    seen.set(m.id, n);
    if (i.unitKey && i.unitKey !== unitKeyOf(m)) throw badRequest(`${label}的单位或换算刚刚被改过，请返回重新打开这张单，核对数量和单价`);
    const q = toScaled(i.quantity, 3);
    if (q === null) throw badRequest(i.quantity ? `${label}的数量不对，请填数字，最多 3 位小数` : `${label}没有填数量`);
    if (q <= 0n) throw badRequest(`${label}的数量要大于 0`);
  });
}

function checkProject(r: Resolved): void {
  if (!r.project) throw badRequest('请选择项目');
  if (r.project.status !== 'active') throw badRequest(`项目"${r.project.name}"已经结束，请重新选择`);
}

/** 交给采购员补充：项目、物资和数量要有，供应商和价格可以空着 */
export function checkHandoff(r: Resolved, original: OrderContent): void {
  checkProject(r);
  checkItems(r, original);
  if (r.content.urgent && !r.content.urgentReason) throw badRequest('勾选了加急，请写明原因');
}

/** 提交审批前的完整检查，金额全部由服务器重新算 */
export function checkSubmit(r: Resolved, original: OrderContent): { lines: CheckedLine[]; freight: bigint; discount: bigint; total: bigint } {
  const c = r.content;
  checkProject(r);
  if (!r.supplier) throw badRequest('请选择供应商；不知道供应商的，可以交给采购员补充');
  assertSupplierUsable(r.supplier);
  checkItems(r, original);
  const lines = c.items.map((i, n): CheckedLine => {
    const m = r.materials[n]!;
    const label = `第 ${n + 1} 种物资"${fullName(m)}"`;
    const { price, quantity, factor, amount } = lineOf(i, m);
    if (price === null) throw badRequest(i.unitPrice ? `${label}的单价不对，请填数字，最多 6 位小数` : `${label}没有填单价`);
    if (quantity! * factor >= 10n ** 21n) throw badRequest(`${label}的数量太大了，请核对`);
    // 单价是 0 的是赠送
    if (price > 0n && !amount) throw badRequest(`${label}的金额不到 1 分钱，请核对单价和数量`);
    return { ...m, quantity: quantity!, price, priceQuantity: quantity! * factor, amount: amount! };
  });
  const freight = toScaled(c.freight || '0', 2);
  if (freight === null) throw badRequest('运费请填数字，最多 2 位小数；没有就填 0');
  const discount = toScaled(c.discount || '0', 2);
  if (discount === null) throw badRequest('优惠请填数字，最多 2 位小数；没有就填 0');
  const goods = lines.reduce((a, l) => a + l.amount, 0n);
  if (discount > goods) throw badRequest('优惠比物资的钱还多，请核对');
  const total = goods + freight - discount;
  if (total <= 0n) throw badRequest('总金额是 0，不用付款，请核对单价和优惠');
  if (total > MAX_TOTAL) throw badRequest('总金额太大了，请核对单价和数量');
  if (!c.expectedOn) throw badRequest('请选择预计到货日');
  if (c.expectedOn < todayCN()) throw badRequest('预计到货日已经过了，请重新选择');
  if (c.deliveryType === 'site' && !c.address) throw badRequest('送到项目现场的，请填写收货地点');
  if (!c.receiver) throw badRequest('请填写收货人');
  if (c.urgent && !c.urgentReason) throw badRequest('勾选了加急，请写明原因');
  return { lines, freight, discount, total };
}

export function assertSupplierUsable(s: { name: string; status: SupplierStatus }): void {
  if (s.status === 'paused' || s.status === 'blacklisted') {
    throw badRequest(`供应商"${s.name}"已经${s.status === 'paused' ? '暂停合作' : '列入黑名单'}，不能用于新的采购`);
  }
}

// ---------- 价格对比 ----------

export interface Compare {
  last: string;
  lastDate: string;
  lastSupplier: string;
  /** 历史统计只在填单和审批时给；批准以后只留当时的"上次" */
  min?: string;
  avg?: string;
  count?: number;
}

export async function compareMap(db: Conn, materialIds: number[]): Promise<Map<number, Compare>> {
  const groups = new Map<number, PricePoint[]>();
  for (const p of await pricePoints(db, { materialIds: [...new Set(materialIds)] })) {
    const list = groups.get(p.materialId);
    if (list) list.push(p);
    else groups.set(p.materialId, [p]);
  }
  return new Map(
    [...groups].map(([id, points]) => {
      const s = priceStats(points)!;
      return [id, { last: s.last.unitPrice, lastDate: s.last.date, lastSupplier: s.last.supplier, min: s.min, avg: s.avg, count: s.count }];
    }),
  );
}

/** 比上次涨跌多少。over：涨幅超过 10%，必须单张审批（A3，固定不变） */
export function change(price: string, last: string): { diff: string; pct: string; over: boolean } {
  const p = toScaled(price, 6)!;
  const l = toScaled(last, 6)!;
  const d = p - l;
  const abs = d < 0n ? -d : d;
  const pct = divRound(abs * 1000n, l);
  const sign = d > 0n ? '+' : d < 0n ? '-' : '';
  return { diff: sign + fromScaled(abs, 6, 2), pct: sign + fromScaled(pct, 1, 1), over: p * 10n > l * 11n };
}

/** 生成单号：字母 + 日期 + 当天序号（D4）。采购单 CG，入库单 RK，出库单 CK，物资合并 HB，领用单 LY，退库单 TK，盘点单 PD，盘点调整单 TZ，费用单 FY */
export async function nextDocNo(trx: Transaction<Database>, prefix: 'CG' | 'RK' | 'CK' | 'HB' | 'LY' | 'TK' | 'PD' | 'TZ' | 'FY'): Promise<string> {
  const day = todayCN().replaceAll('-', '');
  await sql`insert into doc_sequences (prefix, day, last_no) values (${prefix}, ${day}, 1) on duplicate key update last_no = last_no + 1`.execute(trx);
  // 要读最新的：同一个事务里前面读过别的表，普通的读可能看不到别人刚用掉的号
  const r = await trx.selectFrom('doc_sequences').select('last_no').where('prefix', '=', prefix).where('day', '=', day).forUpdate().executeTakeFirstOrThrow();
  return `${prefix}${day}-${String(r.last_no).padStart(2, '0')}`;
}

/** 锁住一张单再改它；看不到的单一律说找不到 */
export async function lockOrder(trx: Transaction<Database>, id: number, auth: AuthInfo): Promise<Selectable<PurchaseOrdersTable>> {
  const o = await trx.selectFrom('purchase_orders').selectAll().where('id', '=', id).where('deleted_at', 'is', null).forUpdate().executeTakeFirst();
  if (!o || !canView(auth, o)) throw notFound('找不到这张单');
  return o;
}
export const stale = (o: { status: OrderStatus; order_no: string | null }) =>
  conflict(`这张单已经变成"${ORDER_STATUS_LABELS[o.status]}"了，请刷新后再看`, { status: o.status, orderNo: o.order_no });
