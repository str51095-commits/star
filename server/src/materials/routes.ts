import type { FastifyInstance } from 'fastify';
import { sql, type ExpressionBuilder, type Transaction } from 'kysely';
import { z } from 'zod';
import { hasRole, requireRole, requireUser } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import type { Database } from '../db/schema.js';
import { fromScaled, toScaled, trimDecimal } from '../lib/decimal.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam, pageQuery } from '../lib/params.js';
import { cleanText, isDuplicate, materialKey, normalizeUnit, searchPatterns } from '../lib/text.js';
import { parse } from '../lib/validate.js';
import { inOpenStocktake, mergeStock, stockOf } from '../stock/service.js';
import { pricePoints, usedInOrders } from './prices.js';
import { applyAliases, CATEGORIES, insertMaterial, priceHistory, priceStats, refreshSearch } from './service.js';

const text = (label: string, max: number) =>
  z.string(`请填写${label}`).transform(cleanText).pipe(z.string().max(max, `${label}最多 ${max} 个字`));
const required = (label: string, max: number) => text(label, max).pipe(z.string().min(1, `请填写${label}`));
const unit = (label: string) =>
  z
    .string(`请填写${label}`)
    .transform(normalizeUnit)
    .pipe(z.string().min(1, `请填写${label}`).max(10, `${label}最多 10 个字`));

const baseFields = {
  name: required('物资名称', 100),
  spec: text('规格型号', 150).optional().default(''),
  category: text('分类', 30)
    .optional()
    .transform((v) => v || '其他'),
  priceUnit: unit('计价单位'),
  stockUnit: unit('库存单位').optional(),
  unitsPerStock: z.string('请填写换算关系').optional(),
};
const createSchema = z.object(baseFields);
const updateSchema = z.object({
  ...baseFields,
  lowStock: z.string().nullish(),
  aliases: z.array(required('别名', 260)).max(50, '别名最多 50 个').default([]),
});

/** 单位和换算：两个单位一样时固定为 1；不一样时必须填"1 块等于多少 W" */
function resolveUnits(b: { priceUnit: string; stockUnit?: string; unitsPerStock?: string }) {
  const stockUnit = b.stockUnit ?? b.priceUnit;
  if (stockUnit === b.priceUnit) return { priceUnit: b.priceUnit, stockUnit, unitsPerStock: '1' };
  const f = toScaled(b.unitsPerStock ?? '', 6);
  if (!f) throw badRequest(`请填写 1 ${stockUnit}等于多少 ${b.priceUnit}（大于 0，最多 6 位小数）`);
  return { priceUnit: b.priceUnit, stockUnit, unitsPerStock: fromScaled(f, 6) };
}

async function duplicateError(db: DB, name: string, spec: string) {
  const row = await db
    .selectFrom('materials as m')
    .leftJoin('materials as t', 't.id', 'm.merged_into')
    .select(['m.id', 'm.status', 't.id as target_id', 't.name as target_name', 't.spec as target_spec'])
    .where('m.name_key', '=', materialKey(name))
    .where('m.spec_key', '=', materialKey(spec))
    .executeTakeFirst();
  if (row?.status === 'merged' && row.target_id) {
    return conflict(`这种物资已经合并到"${row.target_name} ${row.target_spec}"了，请直接用那一条`, { existingId: row.target_id });
  }
  return conflict('物资库里已经有名称和规格一样的物资了', row ? { existingId: row.id } : undefined);
}

/** 库存单位能不能改：仓库里还有货，或者有没走完的采购单，改了数量就对不上了 */
async function stockUnitInUse(trx: Transaction<Database>, id: number, next: string): Promise<string | null> {
  const s = await trx.selectFrom('stock').select('quantity').where('material_id', '=', id).where('quantity', '>', '0').executeTakeFirst();
  if (s) return '仓库里还有这种物资，库存单位不能改，否则数量就对不上了';
  const o = await trx
    .selectFrom('purchase_order_items as i')
    .innerJoin('purchase_orders as o', (j) => j.onRef('o.id', '=', 'i.order_id').onRef('o.version', '=', 'i.version'))
    .select('o.order_no')
    .where('i.material_id', '=', id)
    .where('i.stock_unit', '!=', next)
    .where('o.status', 'in', ['pending', 'to_pay', 'to_receive', 'partial'])
    .limit(1)
    .executeTakeFirst();
  if (o) return `采购单 ${o.order_no} 还没走完，用的是现在的库存单位，等货到齐了再改`;
  const r = await trx
    .selectFrom('stock_request_items as i')
    .innerJoin('stock_requests as r', 'r.id', 'i.request_id')
    .select('r.doc_no')
    .where('i.material_id', '=', id)
    .where('r.status', '=', 'pending')
    .limit(1)
    .executeTakeFirst();
  if (r) return `${r.doc_no} 还在等仓管确认，用的是现在的库存单位，等确认了再改`;
  const l = await trx
    .selectFrom('project_list_items as i')
    .innerJoin('project_lists as l', 'l.id', 'i.list_id')
    .innerJoin('projects as p', 'p.id', 'l.project_id')
    .select('p.name')
    .where('i.material_id', '=', id)
    .where('i.stock_unit', '!=', next)
    .where('l.replaced_at', 'is', null)
    .where('p.status', '=', 'active')
    .limit(1)
    .executeTakeFirst();
  if (l) return `项目"${l.name}"的用料清单里有这种物资，用的是现在的库存单位，改了就对不上了`;
  const t = await inOpenStocktake(trx, id);
  return t ? `盘点单 ${t.doc_no} 里正在盘这种物资，等盘点完成再改库存单位` : null;
}

export async function materialRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;

  /** 列表和搜索。多个词用空格隔开，每个词都要匹配上。 */
  app.get('/', async (req) => {
    requireUser(req);
    const { q, limit, offset } = pageQuery(req);
    const category = String((req.query as { category?: string }).category ?? '');
    const filter = (eb: ExpressionBuilder<Database, 'materials'>) =>
      eb.and([
        eb('status', '=', 'active'),
        ...(category ? [eb('category', '=', category)] : []),
        ...searchPatterns(q).map((p) => eb('search_text', 'like', p)),
      ]);
    const total = await db.selectFrom('materials').select(sql<number>`count(*)`.as('n')).where(filter).executeTakeFirstOrThrow();
    const rows = await db
      .selectFrom('materials')
      .select([
        'id',
        'name',
        'spec',
        'category',
        'price_unit',
        'stock_unit',
        'units_per_stock',
      ])
      .where(filter)
      .orderBy('name_py')
      .orderBy('name')
      .orderBy('spec_key')
      .orderBy('id')
      .limit(limit)
      .offset(offset)
      .execute();
    const last = new Map<number, string>();
    // 最近的在前，每种物资只取第一条
    for (const p of await pricePoints(db, { materialIds: rows.map((r) => r.id) })) {
      if (!last.has(p.materialId)) last.set(p.materialId, p.unitPrice);
    }
    const stock = await stockOf(db, rows.map((r) => r.id));
    return {
      total: Number(total.n),
      items: rows.map((r) => ({
        id: r.id,
        name: r.name,
        spec: r.spec,
        category: r.category,
        priceUnit: r.price_unit,
        stockUnit: r.stock_unit,
        unitsPerStock: trimDecimal(r.units_per_stock),
        lastPrice: last.get(r.id) ?? null,
        stock: stock(r.id),
      })),
    };
  });

  /** 分类：常用的几种 + 库里已经用过的 */
  app.get('/categories', async (req) => {
    requireUser(req);
    const rows = await db.selectFrom('materials').select('category').distinct().where('status', '=', 'active').orderBy('category').execute();
    return { categories: [...new Set([...CATEGORIES, ...rows.map((r) => r.category)])] };
  });

  app.get('/:id', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    const m = await db.selectFrom('materials').selectAll().where('id', '=', id).executeTakeFirst();
    if (!m) throw notFound('找不到这种物资');
    if (m.status === 'merged') {
      // 旧链接也能找到合并后的那一条
      return { mergedInto: m.merged_into };
    }
    const aliases = await db
      .selectFrom('material_aliases')
      .select('alias')
      .where('material_id', '=', id)
      .where('removed_at', 'is', null)
      .orderBy('id')
      .execute();
    const all = await priceHistory(db, id);
    const suppliers = [...new Map(all.map((p) => [p.supplierId, p.supplier]))].map(([sid, name]) => ({ id: sid, name }));
    // 按供应商筛选时，上次价、最低价、平均价也只算这一家的
    const supplierId = Number((req.query as { supplierId?: string }).supplierId) || 0;
    const points = supplierId ? all.filter((p) => p.supplierId === supplierId) : all;
    const stock = await stockOf(db, [id]);
    return {
      material: {
        id: m.id,
        name: m.name,
        spec: m.spec,
        category: m.category,
        priceUnit: m.price_unit,
        stockUnit: m.stock_unit,
        unitsPerStock: trimDecimal(m.units_per_stock),
        stock: stock(id),
        lowStock: m.low_stock === null ? null : trimDecimal(m.low_stock),
        aliases: aliases.map((a) => a.alias),
        priceUnitLocked: all.length > 0 || (await usedInOrders(db, id)),
      },
      suppliers,
      stats: priceStats(points),
      prices: points,
      can: { edit: hasRole(auth, 'buyer', 'warehouse', 'admin'), merge: hasRole(auth, 'admin') },
    };
  });

  /** 当场新增：所有员工都可以 */
  app.post('/', async (req) => {
    const auth = requireUser(req);
    const b = parse(createSchema, req.body);
    const units = resolveUnits(b);
    try {
      const id = await db.transaction().execute(async (trx) => {
        const newId = await insertMaterial(trx, { name: b.name, spec: b.spec, category: b.category, ...units }, auth.userId);
        await writeLog(trx, {
          targetType: 'material',
          targetId: newId,
          action: 'create',
          operatorId: auth.userId,
          detail: { name: b.name, spec: b.spec, category: b.category, ...units },
          ip: req.ip,
        });
        return newId;
      });
      return { id };
    } catch (err) {
      if (isDuplicate(err)) throw await duplicateError(db, b.name, b.spec);
      throw err;
    }
  });

  app.put('/:id', async (req) => {
    const auth = requireRole(req, 'buyer', 'warehouse', 'admin');
    const id = idParam(req);
    const b = parse(updateSchema, req.body);
    const units = resolveUnits(b);
    let lowStock: string | null = null;
    if (b.lowStock) {
      const v = toScaled(b.lowStock, 3);
      if (v === null) throw badRequest('低库存线请填数字，最多 3 位小数；不需要提醒就留空');
      lowStock = fromScaled(v, 3);
    }
    try {
      await db.transaction().execute(async (trx) => {
        const old = await trx.selectFrom('materials').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
        if (!old) throw notFound('找不到这种物资');
        if (old.status !== 'active') throw badRequest('这种物资已经合并到别的物资了，不能再修改');
        if (old.price_unit !== units.priceUnit) {
          const used = await trx.selectFrom('imported_prices').select('id').where('material_id', '=', id).where('voided_at', 'is', null).limit(1).executeTakeFirst();
          if (used || (await usedInOrders(trx, id))) throw badRequest('这种物资已经有历史价格或采购单，计价单位不能再改，否则以前的价格就对不上了');
        }
        if (old.stock_unit !== units.stockUnit) {
          const why = await stockUnitInUse(trx, id, units.stockUnit);
          if (why) throw badRequest(why);
        }
        const next = {
          name: b.name,
          spec: b.spec,
          category: b.category,
          price_unit: units.priceUnit,
          stock_unit: units.stockUnit,
          units_per_stock: units.unitsPerStock,
          low_stock: lowStock,
        };
        await trx
          .updateTable('materials')
          .set({ ...next, name_key: materialKey(b.name), spec_key: materialKey(b.spec), updated_by: auth.userId })
          .where('id', '=', id)
          .execute();
        const aliasChange = await applyAliases(trx, id, b.aliases, auth.userId);
        await refreshSearch(trx, id);
        const before = {
          ...Object.fromEntries(Object.keys(next).map((k) => [k, old[k as keyof typeof next]])),
          units_per_stock: trimDecimal(old.units_per_stock),
          low_stock: old.low_stock === null ? null : trimDecimal(old.low_stock),
        } as Record<string, unknown>;
        const changes = Object.fromEntries(
          Object.entries(next)
            .filter(([k, v]) => before[k] !== v)
            .map(([k, v]) => [k, [before[k], v]]),
        );
        await writeLog(trx, {
          targetType: 'material',
          targetId: id,
          action: 'update',
          operatorId: auth.userId,
          detail: { changes, aliasesAdded: aliasChange.added, aliasesRemoved: aliasChange.removed },
          ip: req.ip,
        });
      });
    } catch (err) {
      if (isDuplicate(err)) throw await duplicateError(db, b.name, b.spec);
      throw err;
    }
    return { ok: true };
  });

  /** 合并重复物资：把 :id 并到 intoId，历史价格和别名都归过去（D18） */
  app.post('/:id/merge', async (req) => {
    const auth = requireRole(req, 'admin');
    const id = idParam(req);
    const { intoId } = parse(z.object({ intoId: z.number('请选择要保留的物资').int().positive() }), req.body);
    if (id === intoId) throw badRequest('不能和自己合并');
    // 和验收入库同时发生时只排队、不会互相卡死
    await db.transaction().setIsolationLevel('read committed').execute(async (trx) => {
      // 总是按编号从小到大加锁，两个人同时合并也不会互相卡住
      const rows = await trx.selectFrom('materials').selectAll().where('id', 'in', [id, intoId]).orderBy('id').forUpdate().execute();
      const from = rows.find((r) => r.id === id);
      const into = rows.find((r) => r.id === intoId);
      if (!from || !into) throw notFound('找不到这种物资');
      if (from.status !== 'active') throw badRequest('这种物资已经合并过了');
      if (into.status !== 'active') throw badRequest('要保留的那条物资已经合并到别处了，请重新选择');
      if (
        from.price_unit !== into.price_unit ||
        from.stock_unit !== into.stock_unit ||
        toScaled(from.units_per_stock, 6) !== toScaled(into.units_per_stock, 6)
      ) {
        throw badRequest('两种物资的单位或换算关系不一样，合并后价格和数量会对不上。请先确认是不是同一种物资，再把单位改成一样的');
      }
      const now = new Date();
      await trx
        .updateTable('materials')
        .set({ status: 'merged', merged_into: intoId, merged_by: auth.userId, merged_at: now })
        .where('id', '=', id)
        .execute();
      // 以前合并到这条的，也一起指向新的
      await trx.updateTable('materials').set({ merged_into: intoId }).where('merged_into', '=', id).execute();
      const moved = await trx
        .updateTable('imported_prices')
        .set({ original_material_id: sql`coalesce(original_material_id, material_id)`, material_id: intoId })
        .where('material_id', '=', id)
        .executeTakeFirst();

      // 采购单里的也一起归过去，单据上仍显示当时的名称
      await trx
        .updateTable('purchase_order_items')
        .set({ original_material_id: sql`coalesce(original_material_id, material_id)`, material_id: intoId })
        .where('material_id', '=', id)
        .execute();

      await mergeStock(trx, id, intoId, into.stock_unit, auth.userId);

      const [fromAliases, intoAliases] = await Promise.all(
        [id, intoId].map((m) =>
          trx.selectFrom('material_aliases').select('alias').where('material_id', '=', m).where('removed_at', 'is', null).orderBy('id').execute(),
        ),
      );
      // 旧的叫法变成别名，以后按旧名字也搜得到
      const oldName = [from.name, from.spec].filter(Boolean).join(' ');
      await applyAliases(trx, intoId, [...intoAliases!.map((a) => a.alias), oldName, ...fromAliases!.map((a) => a.alias)], auth.userId);
      await refreshSearch(trx, intoId);
      const detail = {
        from: { id, name: from.name, spec: from.spec },
        into: { id: intoId, name: into.name, spec: into.spec },
        pricesMoved: Number(moved.numUpdatedRows),
      };
      for (const targetId of [id, intoId]) {
        await writeLog(trx, { targetType: 'material', targetId, action: 'merge', operatorId: auth.userId, detail, ip: req.ip });
      }
    });
    return { id: intoId };
  });
}
