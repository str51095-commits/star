import { sql } from 'kysely';
import { hasRole } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import { divRound, fromScaled, toScaled, trimDecimal } from '../lib/decimal.js';
import type { OrderStatus } from '../db/schema.js';
import { APPROVED_STATUSES } from '../materials/prices.js';
import type { Conn } from '../materials/service.js';

/** 用料清单原件 */
export const LIST_FILE = 'project_list';

/** 项目的清单和领用：管采购和仓库的都能看，项目经理只能看自己的项目（D36） */
export const canViewProject = (auth: AuthInfo, projectId: number) => hasRole(auth, 'gm', 'buyer', 'finance', 'warehouse') || auth.managed.includes(projectId);
/** 上传、修改清单：这个项目的项目经理；总经理和管理员也可以 */
export const canEditList = (auth: AuthInfo, projectId: number) => hasRole(auth, 'gm') || auth.managed.includes(projectId);
/** 项目一共花了多少（D36） */
export const canSeeSpending = (auth: AuthInfo) => hasRole(auth, 'gm', 'finance');

const qty = (v: string): bigint => (v.startsWith('-') ? -toScaled(v.slice(1), 3)! : toScaled(v, 3)!);
const text = (v: bigint) => fromScaled(v, 3);
const keyOf = (materialId: number, unit: string) => `${materialId}|${unit}`;

export interface Usage {
  materialId: number;
  name: string;
  spec: string;
  unit: string;
  quantity: bigint;
}

/**
 * 这个项目领了多少：领用出库减去退库，加上直接送到现场的（东西也是这个项目用了）。
 * 物资合并过的算到保留的那一条上。
 */
export async function issuedOf(db: Conn, projectId: number): Promise<Usage[]> {
  const rows = await db
    .selectFrom('stock_docs as d')
    .innerJoin('stock_doc_items as i', 'i.doc_id', 'd.id')
    .innerJoin('materials as o', 'o.id', 'i.material_id')
    .innerJoin('materials as m', (j) => j.on('m.id', '=', sql<number>`coalesce(o.merged_into, o.id)`))
    .select(['m.id', 'm.name', 'm.spec', 'i.stock_unit'])
    .select(sql<string>`-sum(i.quantity)`.as('n'))
    .where('d.project_id', '=', projectId)
    .where('d.type', 'in', ['issue_out', 'return_in', 'direct_out'])
    .groupBy(['m.id', 'm.name', 'm.spec', 'i.stock_unit'])
    .orderBy('m.id')
    .execute();
  return rows.map((r) => ({ materialId: r.id, name: r.name, spec: r.spec, unit: r.stock_unit, quantity: qty(r.n) })).filter((r) => r.quantity !== 0n);
}

/** 提交了、仓管还没确认的领用 */
async function pendingOf(db: Conn, projectId: number): Promise<Map<string, bigint>> {
  const rows = await db
    .selectFrom('stock_requests as r')
    .innerJoin('stock_request_items as i', 'i.request_id', 'r.id')
    .innerJoin('materials as o', 'o.id', 'i.material_id')
    .select(sql<number>`coalesce(o.merged_into, o.id)`.as('material_id'))
    .select(['i.stock_unit', 'i.quantity'])
    .where('r.project_id', '=', projectId)
    .where('r.type', '=', 'issue')
    .where('r.status', '=', 'pending')
    .execute();
  const m = new Map<string, bigint>();
  for (const r of rows) m.set(keyOf(r.material_id, r.stock_unit), (m.get(keyOf(r.material_id, r.stock_unit)) ?? 0n) + qty(r.quantity));
  return m;
}

/** 交给采购员补充的、撤回修改的，内容还在草稿里 */
const IN_DRAFT: OrderStatus[] = ['to_fill', 'revising'];

export interface Bought {
  /** 验收合格的 */
  arrived: bigint;
  /** 提交了还没到的，包括等审批、等付款的 */
  coming: bigint;
}
/** 给这个项目买了多少。驳回、作废的不算；退款不再要的不算。 */
async function boughtOf(db: Conn, projectId: number): Promise<Map<string, Bought>> {
  const map = new Map<string, Bought>();
  const add = (materialId: number, unit: string, arrived: bigint, coming: bigint) => {
    const k = keyOf(materialId, unit);
    const b = map.get(k) ?? { arrived: 0n, coming: 0n };
    map.set(k, { arrived: b.arrived + arrived, coming: b.coming + coming });
  };
  const rows = await db
    .selectFrom('purchase_orders as o')
    .innerJoin('purchase_order_items as i', (j) => j.onRef('i.order_id', '=', 'o.id').onRef('i.version', '=', 'o.version'))
    .innerJoin('materials as m', 'm.id', 'i.material_id')
    .select(sql<number>`coalesce(m.merged_into, m.id)`.as('material_id'))
    .select(['i.stock_unit', 'i.quantity', 'i.accepted', 'i.settled'])
    .where('o.project_id', '=', projectId)
    .where('o.status', 'in', ['pending', ...APPROVED_STATUSES])
    .execute();
  for (const r of rows) add(r.material_id, r.stock_unit, qty(r.accepted), qty(r.quantity) - qty(r.settled));

  const drafts = await db.selectFrom('purchase_orders').select('draft').where('project_id', '=', projectId).where('status', 'in', IN_DRAFT).execute();
  const lines = drafts.flatMap((d) => d.draft?.items ?? []).flatMap((i) => ({ id: i.materialId, n: toScaled(i.quantity, 3) ?? 0n }));
  if (lines.length) {
    const units = await db
      .selectFrom('materials')
      .select(['id', 'stock_unit'])
      .select(sql<number>`coalesce(merged_into, id)`.as('to'))
      .where('id', 'in', [...new Set(lines.map((l) => l.id))])
      .execute();
    for (const l of lines) {
      const m = units.find((u) => u.id === l.id);
      if (m) add(m.to, m.stock_unit, 0n, l.n);
    }
  }
  return map;
}
/**
 * 已经有着落的：领走的和买到货的取大的那个（买到仓库再领走是同一批货，不能加两次；
 * 从仓库备货领的没给这个项目买过），再加上还没到的。
 */
const covered = (issued: bigint, b: Bought | undefined) => (issued > (b?.arrived ?? 0n) ? issued : (b?.arrived ?? 0n)) + (b?.coming ?? 0n);

export const currentList = (db: Conn, projectId: number) =>
  db.selectFrom('project_lists as l').innerJoin('users as u', 'u.id', 'l.created_by').select(['l.id', 'l.version', 'l.created_at', 'u.name as by']).where('l.project_id', '=', projectId).where('l.replaced_at', 'is', null).executeTakeFirst();

export const listItems = (db: Conn, listId: number) =>
  db
    .selectFrom('project_list_items as i')
    .innerJoin('materials as o', 'o.id', 'i.material_id')
    .innerJoin('materials as m', (j) => j.on('m.id', '=', sql<number>`coalesce(o.merged_into, o.id)`))
    .select(['i.seq', 'i.group_name', 'i.name', 'i.spec', 'i.stock_unit', 'i.quantity', 'm.id as material_id', 'm.name as m_name', 'm.spec as m_spec', 'm.price_unit as m_price_unit', 'm.stock_unit as m_stock_unit', 'm.units_per_stock as m_units'])
    .where('i.list_id', '=', listId)
    .orderBy('i.seq')
    .execute();

export type ItemState = 'none' | 'partial' | 'done' | 'over';

/** 清单里每种材料领了多少；清单外领的另外列 */
export async function listProgress(db: Conn, projectId: number, listId: number | null) {
  const [items, issued, pending, bought] = await Promise.all([listId ? listItems(db, listId) : [], issuedOf(db, projectId), pendingOf(db, projectId), boughtOf(db, projectId)]);
  const total = new Map(issued.map((i) => [keyOf(i.materialId, i.unit), i.quantity]));
  const needs = new Map<string, bigint>();
  for (const i of items) needs.set(keyOf(i.material_id, i.stock_unit), (needs.get(keyOf(i.material_id, i.stock_unit)) ?? 0n) + qty(i.quantity));
  const left = new Map(total);
  const lastOf = new Map(items.map((i) => [keyOf(i.material_id, i.stock_unit), i.seq]));
  const out = items.map((i) => {
    const key = keyOf(i.material_id, i.stock_unit);
    const need = qty(i.quantity);
    const have = left.get(key) ?? 0n;
    // 两行后来合并成同一种物资的：先填满前一行，多出来的算在最后一行
    const mine = lastOf.get(key) === i.seq || have < need ? have : need;
    left.set(key, have - mine);
    const last = lastOf.get(key) === i.seq;
    const waiting = last ? (pending.get(key) ?? 0n) : 0n;
    const b = last ? bought.get(key) : undefined;
    const gap = last ? needs.get(key)! - covered(total.get(key) ?? 0n, b) : 0n;
    const state: ItemState = mine > need ? 'over' : mine === need ? 'done' : mine > 0n ? 'partial' : 'none';
    return {
      seq: i.seq,
      group: i.group_name,
      materialId: i.material_id,
      name: i.name,
      spec: i.spec,
      /** 物资库里叫别的名字的，写出来好找 */
      materialName: [i.m_name, i.m_spec].filter(Boolean).join(' '),
      unit: i.stock_unit,
      quantity: text(need),
      issued: text(mine),
      pending: text(waiting),
      /** 开采购单用：物资库里的名称和单位 */
      buy: { name: i.m_name, spec: i.m_spec, priceUnit: i.m_price_unit, stockUnit: i.m_stock_unit, unitsPerStock: trimDecimal(i.m_units) },
      /** 给这个项目买了多少、其中多少还没到、还差多少没买。同一种物资占两行的，合在最后一行算，前面的是空的 */
      bought: !last ? null : text((b?.arrived ?? 0n) + (b?.coming ?? 0n)),
      coming: text(b?.coming ?? 0n),
      short: text(gap > 0n ? gap : 0n),
      /** 买得比清单多 */
      overBought: gap < 0n && b && b.arrived + b.coming > needs.get(key)! ? text(b.arrived + b.coming - needs.get(key)!) : null,
      over: mine > need ? text(mine - need) : null,
      state,
    };
  });
  const extra = issued.filter((i) => !lastOf.has(keyOf(i.materialId, i.unit))).map((i) => ({ materialId: i.materialId, name: i.name, spec: i.spec, unit: i.unit, issued: text(i.quantity) }));
  return { items: out, extra };
}

export interface ListUsage {
  need: bigint;
  issued: bigint;
  /** 已经有着落的：领走的、买了的，包括等审批的 */
  covered: bigint;
}
/** 清单总数、已经领走的和已经买的，按物资算；这个项目没有清单的返回空 */
export async function listUsage(db: Conn, projectId: number) {
  const list = await currentList(db, projectId);
  if (!list) return null;
  const [items, issued, bought] = await Promise.all([listItems(db, list.id), issuedOf(db, projectId), boughtOf(db, projectId)]);
  const map = new Map<string, ListUsage>();
  for (const i of items) {
    const k = keyOf(i.material_id, i.stock_unit);
    map.set(k, { need: (map.get(k)?.need ?? 0n) + qty(i.quantity), issued: 0n, covered: 0n });
  }
  for (const i of issued) {
    const u = map.get(keyOf(i.materialId, i.unit));
    if (u) u.issued = i.quantity;
  }
  for (const [k, u] of map) u.covered = covered(u.issued, bought.get(k));
  return map;
}

/** 领用单里的一种：清单要多少、领过多少、这次领了会不会超 */
export function listNote(usage: Map<string, ListUsage>, i: { material_id: number; stock_unit: string; quantity: string }) {
  const u = usage.get(keyOf(i.material_id, i.stock_unit));
  if (!u) return { inList: false, need: null, issued: null, over: null };
  const over = u.issued + qty(i.quantity) - u.need;
  return { inList: true, need: text(u.need), issued: text(u.issued), over: over > 0n ? text(over) : null };
}

/** 待审批的采购单里的一种：清单要多少、除了这张单已经有多少、批了会不会超 */
export function purchaseNote(usage: Map<string, ListUsage>, i: { material_id: number; stock_unit: string; quantity: string }) {
  const u = usage.get(keyOf(i.material_id, i.stock_unit));
  if (!u) return { inList: false, need: null, have: null, over: null };
  // 这张单自己也算在"没到的"里，先减掉
  const have = u.covered - qty(i.quantity);
  const over = u.covered - u.need;
  return { inList: true, need: text(u.need), have: text(have), over: over > 0n ? text(over) : null };
}

/**
 * 这个项目用掉的料值多少钱（分）：领走的和直接送到现场的，按买价的平均数算。
 * 先用系统里批准的采购单，没有的再用导入的历史价格；赠送的不算价格。都没有的算不出来，另外数出来。
 */
export async function usedValue(db: Conn, projectId: number): Promise<{ fen: bigint; unpriced: number }> {
  const used = (await issuedOf(db, projectId)).filter((i) => i.quantity > 0n);
  if (!used.length) return { fen: 0n, unpriced: 0 };
  const ids = used.map((i) => i.materialId);
  const canonical = sql<number>`coalesce(m.merged_into, m.id)`;
  const orders = await db
    .selectFrom('purchase_orders as o')
    .innerJoin('purchase_order_items as i', (j) => j.onRef('i.order_id', '=', 'o.id').onRef('i.version', '=', 'o.version'))
    .innerJoin('materials as m', 'm.id', 'i.material_id')
    .select(canonical.as('material_id'))
    .select(['i.stock_unit', sql<string>`sum(i.amount)`.as('amount'), sql<string>`sum(i.quantity)`.as('quantity')])
    .where('o.status', 'in', APPROVED_STATUSES)
    .where('i.unit_price', '>', '0')
    .where(canonical, 'in', ids)
    .groupBy([canonical, 'i.stock_unit'])
    .execute();
  const imported = await db
    .selectFrom('imported_prices as p')
    .innerJoin('materials as m', 'm.id', 'p.material_id')
    .innerJoin('materials as k', (j) => j.on('k.id', '=', canonical))
    .select(['k.id as material_id', 'k.stock_unit', 'k.units_per_stock', sql<string>`round(avg(p.unit_price), 6)`.as('price')])
    .where('p.voided_at', 'is', null)
    .where('p.unit_price', '>', '0')
    .where('k.id', 'in', ids)
    .groupBy(['k.id', 'k.stock_unit', 'k.units_per_stock'])
    .execute();
  let fen = 0n;
  let unpriced = 0;
  for (const u of used) {
    const o = orders.find((r) => r.material_id === u.materialId && r.stock_unit === u.unit);
    const p = imported.find((r) => r.material_id === u.materialId && r.stock_unit === u.unit);
    if (o) fen += divRound(u.quantity * BigInt(o.amount), qty(o.quantity));
    else if (p) fen += divRound(toScaled(p.price, 6)! * u.quantity * toScaled(p.units_per_stock, 6)!, 10n ** 13n);
    else unpriced += 1;
  }
  return { fen, unpriced };
}
