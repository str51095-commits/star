import { sql } from 'kysely';
import { hasRole } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import { fromScaled, toScaled } from '../lib/decimal.js';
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

export const currentList = (db: Conn, projectId: number) =>
  db.selectFrom('project_lists as l').innerJoin('users as u', 'u.id', 'l.created_by').select(['l.id', 'l.version', 'l.created_at', 'u.name as by']).where('l.project_id', '=', projectId).where('l.replaced_at', 'is', null).executeTakeFirst();

export const listItems = (db: Conn, listId: number) =>
  db
    .selectFrom('project_list_items as i')
    .innerJoin('materials as o', 'o.id', 'i.material_id')
    .innerJoin('materials as m', (j) => j.on('m.id', '=', sql<number>`coalesce(o.merged_into, o.id)`))
    .select(['i.seq', 'i.group_name', 'i.name', 'i.spec', 'i.stock_unit', 'i.quantity', 'm.id as material_id', 'm.name as m_name', 'm.spec as m_spec'])
    .where('i.list_id', '=', listId)
    .orderBy('i.seq')
    .execute();

export type ItemState = 'none' | 'partial' | 'done' | 'over';

/** 清单里每种材料领了多少；清单外领的另外列 */
export async function listProgress(db: Conn, projectId: number, listId: number | null) {
  const [items, issued, pending] = await Promise.all([listId ? listItems(db, listId) : [], issuedOf(db, projectId), pendingOf(db, projectId)]);
  const left = new Map(issued.map((i) => [keyOf(i.materialId, i.unit), i.quantity]));
  const lastOf = new Map(items.map((i) => [keyOf(i.material_id, i.stock_unit), i.seq]));
  const out = items.map((i) => {
    const key = keyOf(i.material_id, i.stock_unit);
    const need = qty(i.quantity);
    const have = left.get(key) ?? 0n;
    // 两行后来合并成同一种物资的：先填满前一行，多出来的算在最后一行
    const mine = lastOf.get(key) === i.seq || have < need ? have : need;
    left.set(key, have - mine);
    const waiting = lastOf.get(key) === i.seq ? (pending.get(key) ?? 0n) : 0n;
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
      over: mine > need ? text(mine - need) : null,
      state,
    };
  });
  const extra = issued.filter((i) => !lastOf.has(keyOf(i.materialId, i.unit))).map((i) => ({ materialId: i.materialId, name: i.name, spec: i.spec, unit: i.unit, issued: text(i.quantity) }));
  return { items: out, extra };
}

/** 清单总数和已经领走的，按物资算；这个项目没有清单的返回空 */
export async function listUsage(db: Conn, projectId: number) {
  const list = await currentList(db, projectId);
  if (!list) return null;
  const [items, issued] = await Promise.all([listItems(db, list.id), issuedOf(db, projectId)]);
  const map = new Map<string, { need: bigint; issued: bigint }>();
  for (const i of items) {
    const k = keyOf(i.material_id, i.stock_unit);
    map.set(k, { need: (map.get(k)?.need ?? 0n) + qty(i.quantity), issued: 0n });
  }
  for (const i of issued) {
    const u = map.get(keyOf(i.materialId, i.unit));
    if (u) u.issued = i.quantity;
  }
  return map;
}

/** 领用单里的一种：清单要多少、领过多少、这次领了会不会超 */
export function listNote(usage: Map<string, { need: bigint; issued: bigint }>, i: { material_id: number; stock_unit: string; quantity: string }) {
  const u = usage.get(keyOf(i.material_id, i.stock_unit));
  if (!u) return { inList: false, need: null, issued: null, over: null };
  const over = u.issued + qty(i.quantity) - u.need;
  return { inList: true, need: text(u.need), issued: text(u.issued), over: over > 0n ? text(over) : null };
}
