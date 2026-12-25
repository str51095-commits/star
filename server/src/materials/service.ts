import type { Kysely, Transaction } from 'kysely';
import type { Database } from '../db/schema.js';
import { divRound, fromScaled, toScaled } from '../lib/decimal.js';
import { initials, materialKey, searchText } from '../lib/text.js';

type Conn = Kysely<Database> | Transaction<Database>;

export const CATEGORIES = ['组件', '逆变器', '电缆', '并网柜', '支架', '其他'];

export interface MaterialInput {
  name: string;
  spec: string;
  category: string;
  priceUnit: string;
  stockUnit: string;
  unitsPerStock: string;
}

export async function insertMaterial(db: Conn, m: MaterialInput, userId: number): Promise<number> {
  const r = await db
    .insertInto('materials')
    .values({
      name: m.name,
      spec: m.spec,
      name_key: materialKey(m.name),
      spec_key: materialKey(m.spec),
      category: m.category,
      price_unit: m.priceUnit,
      stock_unit: m.stockUnit,
      units_per_stock: m.unitsPerStock,
      name_py: initials(m.name).slice(0, 100),
      search_text: searchText([m.name, m.spec]),
      created_by: userId,
    })
    .executeTakeFirstOrThrow();
  return Number(r.insertId);
}

/** 按现在的名称、规格和别名重新生成搜索用的文字 */
export async function refreshSearch(trx: Transaction<Database>, id: number): Promise<void> {
  const m = await trx.selectFrom('materials').select(['name', 'spec']).where('id', '=', id).executeTakeFirstOrThrow();
  const aliases = await trx
    .selectFrom('material_aliases')
    .select('alias')
    .where('material_id', '=', id)
    .where('removed_at', 'is', null)
    .orderBy('id')
    .execute();
  await trx
    .updateTable('materials')
    .set({ search_text: searchText([m.name, m.spec, ...aliases.map((a) => a.alias)]) })
    .where('id', '=', id)
    .execute();
}

/** 把别名改成 want：多的新增，少的标记去掉（不删除） */
export async function applyAliases(trx: Transaction<Database>, id: number, want: string[], userId: number) {
  const current = await trx
    .selectFrom('material_aliases')
    .select(['id', 'alias', 'alias_key'])
    .where('material_id', '=', id)
    .where('removed_at', 'is', null)
    .execute();
  const wantMap = new Map(want.map((a) => [materialKey(a), a]));
  const have = new Set(current.map((a) => a.alias_key));
  const removed = current.filter((a) => !wantMap.has(a.alias_key));
  const added = [...wantMap].filter(([k]) => k && !have.has(k));
  if (removed.length) {
    await trx
      .updateTable('material_aliases')
      .set({ removed_at: new Date(), removed_by: userId })
      .where(
        'id',
        'in',
        removed.map((a) => a.id),
      )
      .execute();
  }
  if (added.length) {
    await trx
      .insertInto('material_aliases')
      .values(added.map(([alias_key, alias]) => ({ material_id: id, alias, alias_key, created_by: userId })))
      .execute();
  }
  return { added: added.map(([, a]) => a), removed: removed.map((a) => a.alias) };
}

export interface PricePoint {
  key: string;
  date: string;
  supplierId: number;
  supplier: string;
  project: string | null;
  unitPrice: string;
  quantity: string | null;
}

/**
 * 一种物资的历史采购价格，最近的在前。
 * 现在只有 Excel 导入的；做采购单模块时，把已批准的采购单价也并进来（D1）。
 */
export async function priceHistory(db: Conn, materialId: number): Promise<PricePoint[]> {
  const rows = await db
    .selectFrom('imported_prices as p')
    .innerJoin('suppliers as s', 's.id', 'p.supplier_id')
    .select(['p.id', 'p.purchased_on', 'p.unit_price', 'p.quantity', 'p.project_name', 's.id as supplier_id', 's.name as supplier'])
    .where('p.material_id', '=', materialId)
    .where('p.voided_at', 'is', null)
    .orderBy('p.purchased_on', 'desc')
    .orderBy('p.id', 'desc')
    .execute();
  return rows.map((r) => ({
    key: `i${r.id}`,
    date: r.purchased_on,
    supplierId: r.supplier_id,
    supplier: r.supplier,
    project: r.project_name,
    unitPrice: fromScaled(toScaled(r.unit_price, 6)!, 6, 2),
    quantity: r.quantity === null ? null : fromScaled(toScaled(r.quantity, 3)!, 3),
  }));
}

/** 上次价、最低价、平均价（每次采购的单价直接平均） */
export function priceStats(points: PricePoint[]) {
  if (!points.length) return null;
  const prices = points.map((p) => toScaled(p.unitPrice, 6)!);
  const min = prices.reduce((a, b) => (b < a ? b : a));
  const sum = prices.reduce((a, b) => a + b, 0n);
  // 平均价除不尽时保留 4 位小数，够看
  const avg = divRound(sum, BigInt(prices.length) * 100n) * 100n;
  return {
    count: points.length,
    last: points[0]!,
    min: fromScaled(min, 6, 2),
    avg: fromScaled(avg, 6, 2),
  };
}
