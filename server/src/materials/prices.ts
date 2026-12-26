import { sql } from 'kysely';
import type { OrderStatus } from '../db/schema.js';
import { fromScaled, toScaled, trimDecimal } from '../lib/decimal.js';
import { todayCN } from '../lib/dates.js';
import type { Conn } from './service.js';

/** 批准以后的状态：这些单据的单价算历史价格（D1）。撤回修改、作废的不算。 */
export const APPROVED_STATUSES: OrderStatus[] = ['to_pay', 'to_receive', 'partial', 'to_invoice', 'done'];

export interface PricePoint {
  key: string;
  date: string;
  supplierId: number;
  supplier: string;
  project: string | null;
  /** 元/计价单位 */
  unitPrice: string;
  /** 按计价单位 */
  quantity: string | null;
}
export interface MaterialPricePoint extends PricePoint {
  materialId: number;
  material: string;
  priceUnit: string;
}

/** 以前每次采购的价格：Excel 导入的 + 已批准的采购单。最近的在前。 */
export async function pricePoints(db: Conn, by: { materialIds?: number[]; supplierId?: number }): Promise<MaterialPricePoint[]> {
  const { materialIds, supplierId } = by;
  if (materialIds && !materialIds.length) return [];
  let imported = db
    .selectFrom('imported_prices as p')
    .innerJoin('suppliers as s', 's.id', 'p.supplier_id')
    .innerJoin('materials as m', 'm.id', 'p.material_id')
    .select(['p.id', 'p.purchased_on', 'p.unit_price', 'p.quantity', 'p.project_name', 's.id as supplier_id', 's.name as supplier'])
    .select(['m.id as material_id', 'm.name', 'm.spec', 'm.price_unit'])
    .where('p.voided_at', 'is', null);
  let ordered = db
    .selectFrom('purchase_orders as o')
    .innerJoin('purchase_order_items as i', (j) => j.onRef('i.order_id', '=', 'o.id').onRef('i.version', '=', 'o.version'))
    .innerJoin('suppliers as s', 's.id', 'o.supplier_id')
    .innerJoin('projects as pr', 'pr.id', 'o.project_id')
    .innerJoin('materials as m', 'm.id', 'i.material_id')
    .select(['i.id', 'o.approved_at', 'i.unit_price', 'i.price_quantity', 'pr.name as project_name', 's.id as supplier_id', 's.name as supplier'])
    .select(['m.id as material_id', 'm.name', 'm.spec', 'm.price_unit'])
    .where('o.status', 'in', APPROVED_STATUSES)
    // 赠送的不算价格
    .where('i.unit_price', '>', '0');
  if (materialIds) {
    imported = imported.where('p.material_id', 'in', materialIds);
    ordered = ordered.where('i.material_id', 'in', materialIds);
  }
  if (supplierId) {
    imported = imported.where('p.supplier_id', '=', supplierId);
    ordered = ordered.where('o.supplier_id', '=', supplierId);
  }
  const base = (r: { supplier_id: number; supplier: string; project_name: string | null; unit_price: string; material_id: number; name: string; spec: string; price_unit: string }) => ({
    supplierId: r.supplier_id,
    supplier: r.supplier,
    project: r.project_name,
    unitPrice: trimDecimal(r.unit_price, 2),
    materialId: r.material_id,
    material: [r.name, r.spec].filter(Boolean).join(' '),
    priceUnit: r.price_unit,
  });
  const rows = [
    ...(await imported.execute()).map((r) => ({
      sort: [r.purchased_on, 0, r.id] as const,
      point: { key: `i${r.id}`, date: r.purchased_on, quantity: r.quantity === null ? null : trimDecimal(r.quantity), ...base(r) },
    })),
    ...(await ordered.execute()).map((r) => {
      const date = todayCN(r.approved_at!);
      return {
        // 同一天的，采购单排在导入的后面发生
        sort: [date, r.approved_at!.getTime(), r.id] as const,
        point: { key: `o${r.id}`, date, quantity: fromScaled(toScaled(r.price_quantity, 9)!, 9), ...base(r) },
      };
    }),
  ];
  rows.sort((a, b) => (a.sort[0] !== b.sort[0] ? (a.sort[0] < b.sort[0] ? 1 : -1) : b.sort[1] - a.sort[1] || b.sort[2] - a.sort[2]));
  return rows.map((r) => r.point);
}

export async function priceHistory(db: Conn, materialId: number): Promise<PricePoint[]> {
  return pricePoints(db, { materialIds: [materialId] });
}

/** 有没有被采购单用到（作废的不算）：用到了计价单位就不能改 */
export async function usedInOrders(db: Conn, materialId: number): Promise<boolean> {
  const r = await db
    .selectFrom('purchase_order_items as i')
    .innerJoin('purchase_orders as o', 'o.id', 'i.order_id')
    .select(sql<number>`1`.as('x'))
    .where('i.material_id', '=', materialId)
    .where('o.status', '!=', 'voided')
    .limit(1)
    .executeTakeFirst();
  return !!r;
}
