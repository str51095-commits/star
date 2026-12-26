import type { Transaction } from 'kysely';
import type { Database, StockDocType } from '../db/schema.js';
import { fromScaled, toScaled } from '../lib/decimal.js';
import { badRequest, conflict } from '../lib/errors.js';
import { nextDocNo } from '../orders/service.js';

/** 第一期只有一个仓库（D21） */
const WAREHOUSE = 1;

/** 数据库里的数量可能带负号，3 位小数 → 放大 1000 倍的整数 */
export const qty = (v: string): bigint => (v.startsWith('-') ? -toScaled(v.slice(1), 3)! : toScaled(v, 3)!);
export const qtyText = (v: bigint) => fromScaled(v, 3);

export interface StockLine {
  materialId: number;
  /** 正数进、负数出，放大 1000 倍 */
  quantity: bigint;
  stockUnit: string;
  orderItemId?: number;
}

/**
 * 库存只能从这里变：开一张出入库单，改库存，记流水，三样在同一个事务里。
 * 先锁住物资（总是按编号从小到大），同一种物资的出入库就排着队来，不会互相盖掉。
 */
export async function moveStock(
  trx: Transaction<Database>,
  doc: { type: StockDocType; by: number; projectId?: number | null; deliveryId?: number; reversalOf?: number },
  lines: StockLine[],
): Promise<string> {
  const materials = await lockMaterials(trx, lines.map((l) => l.materialId));
  // 入库 RK、出库 CK。冲销时也按实际进出编号，这样总是先用 RK 再用 CK，几个人同时操作不会互相卡住
  const docNo = await nextDocNo(trx, doc.type === 'merge' ? 'HB' : lines[0]!.quantity > 0n ? 'RK' : 'CK');
  const r = await trx
    .insertInto('stock_docs')
    .values({
      doc_no: docNo,
      type: doc.type,
      warehouse_id: WAREHOUSE,
      project_id: doc.projectId ?? null,
      delivery_id: doc.deliveryId ?? null,
      reversal_of: doc.reversalOf ?? null,
      created_by: doc.by,
    })
    .executeTakeFirstOrThrow();
  const docId = Number(r.insertId);
  for (const l of lines) {
    const m = materials.get(l.materialId)!;
    const name = [m.name, m.spec].filter(Boolean).join(' ');
    if (m.stock_unit !== l.stockUnit) {
      throw badRequest(`"${name}"在物资库里的库存单位改成了"${m.stock_unit}"，和采购单上的"${l.stockUnit}"不一样。请先到物资库把库存单位改回"${l.stockUnit}"`);
    }
    const old = await trx.selectFrom('stock').select('quantity').where('material_id', '=', l.materialId).where('warehouse_id', '=', WAREHOUSE).forUpdate().executeTakeFirst();
    const before = old ? qty(old.quantity) : 0n;
    const balance = before + l.quantity;
    if (balance < 0n) throw conflict(`"${name}"仓库里只剩 ${qtyText(before)} ${m.stock_unit}，不够减 ${qtyText(-l.quantity)} ${m.stock_unit}`);
    if (old) await trx.updateTable('stock').set({ quantity: qtyText(balance) }).where('material_id', '=', l.materialId).where('warehouse_id', '=', WAREHOUSE).execute();
    else await trx.insertInto('stock').values({ material_id: l.materialId, warehouse_id: WAREHOUSE, quantity: qtyText(balance) }).execute();
    await trx
      .insertInto('stock_doc_items')
      .values({ doc_id: docId, material_id: l.materialId, quantity: qtyText(l.quantity), stock_unit: l.stockUnit, order_item_id: l.orderItemId ?? null, unit_cost: null })
      .execute();
    await trx.insertInto('stock_ledger').values({ material_id: l.materialId, warehouse_id: WAREHOUSE, doc_id: docId, change_qty: qtyText(l.quantity), balance: qtyText(balance) }).execute();
  }
  return docNo;
}

export async function lockMaterials(trx: Transaction<Database>, ids: number[]) {
  const rows = await trx
    .selectFrom('materials')
    .select(['id', 'name', 'spec', 'stock_unit'])
    .where('id', 'in', [...new Set(ids)])
    .orderBy('id')
    .forUpdate()
    .execute();
  return new Map(rows.map((m) => [m.id, m]));
}

/** 合并重复物资时，把库存也移过去（D18）。两种物资已经在外面锁住了。 */
export async function mergeStock(trx: Transaction<Database>, from: number, into: number, stockUnit: string, by: number): Promise<void> {
  const s = await trx.selectFrom('stock').select('quantity').where('material_id', '=', from).where('warehouse_id', '=', WAREHOUSE).forUpdate().executeTakeFirst();
  const q = s ? qty(s.quantity) : 0n;
  if (!q) return;
  await moveStock(trx, { type: 'merge', by }, [
    { materialId: from, quantity: -q, stockUnit },
    { materialId: into, quantity: q, stockUnit },
  ]);
}
