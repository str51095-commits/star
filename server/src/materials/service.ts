import type { Kysely, Transaction } from 'kysely';
import type { Database } from '../db/schema.js';
import { divRound, fromScaled, toScaled, trimDecimal } from '../lib/decimal.js';
import { initials, materialKey, searchText } from '../lib/text.js';

export type Conn = Kysely<Database> | Transaction<Database>;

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

export { priceHistory, type PricePoint } from './prices.js';
import type { PricePoint } from './prices.js';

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

/** 名称和规格都一样才算同一种，别名也算；不像的不自动选，由人来选 */
export async function findMaterial(db: Conn, name: string, spec: string) {
  const cols = ['m.id', 'm.name', 'm.spec', 'm.status', 'm.merged_into', 'm.price_unit', 'm.stock_unit', 'm.units_per_stock'] as const;
  let m = await db.selectFrom('materials as m').select(cols).where('m.name_key', '=', materialKey(name)).where('m.spec_key', '=', materialKey(spec)).executeTakeFirst();
  if (!m) {
    const byAlias = await db
      .selectFrom('material_aliases as a')
      .innerJoin('materials as m', 'm.id', 'a.material_id')
      .select(cols)
      .where('a.removed_at', 'is', null)
      .where('a.alias_key', 'in', [materialKey(`${name} ${spec}`), materialKey(name)])
      .where('m.spec_key', '=', materialKey(spec))
      .limit(2)
      .execute();
    if (byAlias.length === 1) m = byAlias[0];
  }
  if (m?.status === 'merged' && m.merged_into) m = await db.selectFrom('materials as m').select(cols).where('m.id', '=', m.merged_into).executeTakeFirst();
  if (!m || m.status !== 'active') return null;
  return { id: m.id, name: m.name, spec: m.spec, priceUnit: m.price_unit, stockUnit: m.stock_unit, unitsPerStock: trimDecimal(m.units_per_stock) };
}
