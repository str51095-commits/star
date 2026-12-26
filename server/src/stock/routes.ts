import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import { hasRole, requireRole, requireUser } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import type { DB } from '../db/index.js';
import type { Database, StockDocType, StockRequestStatus, StockRequestsTable, StockRequestType, StocktakesTable, StocktakeStatus } from '../db/schema.js';
import { toScaled } from '../lib/decimal.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam, pageQuery } from '../lib/params.js';
import { cleanText, isDuplicate, searchPatterns } from '../lib/text.js';
import { parse } from '../lib/validate.js';
import { listNote, listUsage } from '../projects/list.js';
import { fullName, nextDocNo } from '../orders/service.js';
import { lockMaterials, moveStock, qty, qtyText, stockOf, WAREHOUSE } from './service.js';

type Trx = Transaction<Database>;
type Request = Selectable<StockRequestsTable>;
type Take = Selectable<StocktakesTable>;

/** 能看库存流水、全部领用单和盘点单的角色 */
const VIEWERS = ['gm', 'buyer', 'finance', 'warehouse'] as const;

export const REQUEST_LABELS: Record<StockRequestType, string> = { issue: '领用', return: '退库' };
const requestStatus = (r: { type: StockRequestType; status: StockRequestStatus }) =>
  ({ pending: '待确认', done: r.type === 'issue' ? '已出库' : '已入库', rejected: '已退回', cancelled: '已撤销' })[r.status];
export const TAKE_LABELS: Record<StocktakeStatus, string> = { counting: '盘点中', review: '待复核', done: '已生效', voided: '已作废' };
const DOC_LABELS: Record<StockDocType, string> = {
  purchase_in: '采购入库',
  direct_in: '直发入库',
  direct_out: '直发出库',
  issue_out: '领用出库',
  return_in: '退库入库',
  stocktake: '盘点调整',
  merge: '合并物资',
};
const ACTION_LABELS: Record<string, string> = {
  submit: '提交',
  confirm: '确认',
  reject: '退回',
  cancel: '撤销',
  create: '开始盘点',
  review: '提交复核',
  approve: '复核通过',
  return: '退回重盘',
  void: '作废',
};

const text = (label: string, max: number) =>
  z
    .string()
    .transform(cleanText)
    .pipe(z.string().max(max, `${label}最多 ${max} 个字`));
const id = z.number().int().positive().max(4294967295);
const reasonSchema = z.object({ reason: text('原因', 200).refine((v) => v.length > 0, '请写明原因') });

const requestSchema = z.object({
  clientKey: z.string('请刷新页面后重试').regex(/^[\w-]{8,40}$/, '请刷新页面后重试'),
  type: z.enum(['issue', 'return'], '请选择领用还是退库'),
  projectId: id.nullable(),
  items: z.array(z.object({ materialId: id, quantity: text('数量', 30) })).max(50, '一张单最多 50 种物资'),
  remark: text('备注', 500).default(''),
});
const countSchema = z.object({
  items: z
    .array(
      z.object({
        materialId: id,
        /** 实盘数：传了就按现在的账面数重新算差异；空文字表示不盘这一种；不传只改原因 */
        actual: text('实盘数', 30).optional(),
        reason: text('差异原因', 200).optional(),
      }),
    )
    .min(1)
    .max(100),
});

const like = (q: string) =>
  cleanText(q)
    .split(' ')
    .filter(Boolean)
    .slice(0, 5)
    .map((w) => `%${w.replace(/[\\%_]/g, (c) => '\\' + c)}%`);

const lowStock = sql<boolean>`(m.low_stock is not null and coalesce(s.quantity, 0) <= m.low_stock)`;

export async function stockRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;

  const log = (trx: Trx, req: FastifyRequest, targetType: 'stock_request' | 'stocktake', targetId: number, action: string, from: string | null, to: string, detail?: Record<string, unknown>) =>
    writeLog(trx, { targetType, targetId, action, operatorId: req.auth!.userId, fromStatus: from, toStatus: to, detail, ip: req.ip });
  async function logsOf(targetType: string, targetId: number) {
    const rows = await db
      .selectFrom('operation_logs as l')
      .leftJoin('users as u', 'u.id', 'l.operator_id')
      .select(['l.id', 'l.action', 'l.detail', 'l.created_at', 'u.name'])
      .where('l.target_type', '=', targetType)
      .where('l.target_id', '=', String(targetId))
      .orderBy('l.id', 'desc')
      .execute();
    return rows.map((l) => ({
      id: l.id,
      actionLabel: ACTION_LABELS[l.action] ?? l.action,
      operator: l.name,
      reason: (l.detail as { reason?: string } | null)?.reason ?? null,
      createdAt: l.created_at,
    }));
  }
  /** 读到的总是最新的，也不会锁住"还没有的行"，几个人同时出入库只排队、不会互相卡死 */
  const tx = <T>(fn: (trx: Trx) => Promise<T>) => db.transaction().setIsolationLevel('read committed').execute(fn);

  // ---------- 库存总览 ----------

  /** filter：have 有货或低库存的，low 只看低库存，all 物资库里全部 */
  app.get('/', async (req) => {
    const auth = requireUser(req);
    const { q, limit, offset } = pageQuery(req);
    const filter = String((req.query as { filter?: string }).filter ?? 'have');
    let base = db
      .selectFrom('materials as m')
      .leftJoin('stock as s', (j) => j.onRef('s.material_id', '=', 'm.id').on('s.warehouse_id', '=', WAREHOUSE))
      .where('m.status', '=', 'active');
    for (const p of searchPatterns(q)) base = base.where('m.search_text', 'like', p);
    const low = await base.where(lowStock).select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow();
    if (filter === 'low') base = base.where(lowStock);
    else if (filter !== 'all') base = base.where((eb) => eb.or([eb('s.quantity', '>', '0'), lowStock]));
    const total = await base.select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow();
    const rows = await base
      .select(['m.id', 'm.name', 'm.spec', 'm.stock_unit', 'm.low_stock', 's.quantity', lowStock.as('low')])
      .orderBy('m.name_py')
      .orderBy('m.name')
      .orderBy('m.spec_key')
      .orderBy('m.id')
      .limit(limit)
      .offset(offset)
      .execute();
    return {
      total: Number(total.n),
      lowCount: Number(low.n),
      items: rows.map((r) => ({
        id: r.id,
        name: r.name,
        spec: r.spec,
        unit: r.stock_unit,
        quantity: qtyText(qty(r.quantity ?? '0')),
        low: !!Number(r.low),
        lowStock: r.low_stock === null ? null : qtyText(qty(r.low_stock)),
      })),
      can: { ledger: hasRole(auth, ...VIEWERS) },
    };
  });

  // ---------- 库存流水 ----------

  app.get('/ledger', async (req) => {
    requireRole(req, ...VIEWERS);
    const { q, limit, offset } = pageQuery(req);
    const materialId = Number((req.query as { materialId?: string }).materialId) || 0;
    const base = db
      .selectFrom('stock_ledger as l')
      .innerJoin('stock_docs as d', 'd.id', 'l.doc_id')
      .innerJoin('materials as m', 'm.id', 'l.material_id')
      .innerJoin('users as u', 'u.id', 'd.created_by')
      .leftJoin('projects as p', 'p.id', 'd.project_id')
      .leftJoin('stock_requests as r', 'r.id', 'd.request_id')
      .leftJoin('users as ru', 'ru.id', 'r.created_by')
      .leftJoin('stocktakes as t', 't.id', 'd.stocktake_id')
      .leftJoin('deliveries as v', 'v.id', 'd.delivery_id')
      .leftJoin('purchase_orders as o', 'o.id', 'v.order_id')
      .where((eb) =>
        eb.and([
          // 合并过来的旧物资，以前的流水也一起列出来
          ...(materialId ? [eb.or([eb('l.material_id', '=', materialId), eb('m.merged_into', '=', materialId)])] : []),
          ...like(q).map((w) =>
            eb.or([eb('m.search_text', 'like', w), eb('d.doc_no', 'like', w), eb('o.order_no', 'like', w), eb('r.doc_no', 'like', w), eb('t.doc_no', 'like', w), eb('p.name', 'like', w), eb('ru.name', 'like', w)]),
          ),
        ]),
      );
    const total = await base.select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow();
    const rows = await base
      .select(['l.id', 'l.material_id', 'l.change_qty', 'l.balance', 'l.created_at', 'd.type', 'd.doc_no', 'd.reversal_of', 'm.name', 'm.spec', 'm.stock_unit', 'u.name as operator', 'p.name as project', 'r.id as request_id', 'r.doc_no as request_no', 'ru.name as requester', 't.id as stocktake_id', 't.doc_no as stocktake_no', 'o.order_no'])
      .orderBy('l.id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute();
    return {
      total: Number(total.n),
      items: rows.map((l) => {
        const change = qty(l.change_qty);
        return {
          id: l.id,
          materialId: l.material_id,
          name: l.name,
          spec: l.spec,
          unit: l.stock_unit,
          change: `${change > 0n ? '+' : ''}${qtyText(change)}`,
          balance: qtyText(qty(l.balance)),
          typeLabel: DOC_LABELS[l.type] + (l.reversal_of ? '（作废退回）' : ''),
          docNo: l.doc_no,
          project: l.project,
          requester: l.requester,
          operator: l.operator,
          /** 点回原来的单据 */
          source: l.order_no
            ? { text: l.order_no, link: `/o/${l.order_no}` }
            : l.request_id
              ? { text: l.request_no!, link: `/stock/requests/${l.request_id}` }
              : l.stocktake_id
                ? { text: l.stocktake_no!, link: `/stocktakes/${l.stocktake_id}` }
                : null,
          createdAt: l.created_at,
        };
      }),
    };
  });

  // ---------- 领用单、退库单 ----------

  const canViewRequest = (auth: AuthInfo, r: Request) => r.created_by === auth.userId || hasRole(auth, ...VIEWERS) || auth.managed.includes(r.project_id);
  async function lockRequest(trx: Trx, req: FastifyRequest): Promise<Request> {
    const r = await trx.selectFrom('stock_requests').selectAll().where('id', '=', idParam(req)).forUpdate().executeTakeFirst();
    if (!r || !canViewRequest(req.auth!, r)) throw notFound('找不到这张单');
    return r;
  }
  function assertPending(r: Request) {
    if (r.status !== 'pending') throw conflict(`这张单已经是"${requestStatus(r)}"了，请刷新后再看`);
  }
  const itemsOf = (dbc: DB | Trx, ids: number[]) => dbc.selectFrom('stock_request_items').selectAll().where('request_id', 'in', ids).orderBy('id').execute();

  app.get('/requests', async (req) => {
    const auth = requireUser(req);
    const { q, limit, offset } = pageQuery(req);
    const { scope, status, project } = req.query as { scope?: string; status?: string; project?: string };
    const projectId = Number(project) || 0;
    const all = scope === 'all';
    const seeAll = hasRole(auth, ...VIEWERS);
    if (all && !seeAll && !hasRole(auth, 'pm')) throw forbidden();
    const base = db
      .selectFrom('stock_requests as r')
      .innerJoin('projects as p', 'p.id', 'r.project_id')
      .innerJoin('users as u', 'u.id', 'r.created_by')
      .where((eb) =>
        eb.and([
          // 项目经理的"全部"是自己项目的
          ...(all ? (seeAll ? [] : [auth.managed.length ? eb('r.project_id', 'in', auth.managed) : sql<boolean>`false`]) : [eb('r.created_by', '=', auth.userId)]),
          ...(projectId ? [eb('r.project_id', '=', projectId)] : []),
          ...(status === 'pending' ? [eb('r.status', '=', 'pending' as const)] : []),
          ...like(q).map((w) =>
            eb.or([
              eb('r.doc_no', 'like', w),
              eb('p.name', 'like', w),
              eb('u.name', 'like', w),
              eb.exists(
                eb
                  .selectFrom('stock_request_items as i')
                  .innerJoin('materials as m', 'm.id', 'i.material_id')
                  .select('i.id')
                  .whereRef('i.request_id', '=', 'r.id')
                  .where((e) => e.or([e('m.search_text', 'like', w), e('i.name', 'like', w)])),
              ),
            ]),
          ),
        ]),
      );
    const total = await base.select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow();
    const rows = await base
      .select(['r.id', 'r.doc_no', 'r.type', 'r.status', 'r.created_at', 'p.name as project', 'u.name as creator'])
      // 等确认的先来的排前面，其他的新的排前面
      .orderBy('r.id', status === 'pending' ? 'asc' : 'desc')
      .limit(limit)
      .offset(offset)
      .execute();
    const items = rows.length ? await itemsOf(db, rows.map((r) => r.id)) : [];
    return {
      total: Number(total.n),
      items: rows.map((r) => ({
        id: r.id,
        docNo: r.doc_no,
        type: r.type,
        typeLabel: REQUEST_LABELS[r.type],
        status: r.status,
        statusLabel: requestStatus(r),
        project: r.project,
        creator: r.creator,
        createdAt: r.created_at,
        lines: items.filter((i) => i.request_id === r.id).map((i) => ({ name: fullName(i), quantity: qtyText(qty(i.quantity)), unit: i.stock_unit })),
      })),
    };
  });

  app.post('/requests', async (req) => {
    const auth = requireUser(req);
    const b = parse(requestSchema, req.body);
    const what = REQUEST_LABELS[b.type];
    const existing = () => db.selectFrom('stock_requests').select(['id', 'doc_no']).where('created_by', '=', auth.userId).where('client_key', '=', b.clientKey).executeTakeFirst();
    const before = await existing();
    if (before) return { id: before.id, docNo: before.doc_no };
    if (!b.projectId) throw badRequest(b.type === 'issue' ? '请选择用在哪个项目' : '请选择从哪个项目退回来');
    if (!b.items.length) throw badRequest('请至少选一种物资');
    if (new Set(b.items.map((i) => i.materialId)).size !== b.items.length) throw badRequest('有一种物资选了两次，请合成一行');
    try {
      return await tx(async (trx) => {
        const p = await trx.selectFrom('projects').select(['id', 'name', 'status', 'is_stock']).where('id', '=', b.projectId!).executeTakeFirst();
        if (!p) throw badRequest('找不到这个项目，请重新选择');
        if (p.is_stock) throw badRequest(`"${p.name}"的货就在仓库里，请选择真正用货的项目`);
        // 结束的项目常有剩料要退，所以退库不限
        if (b.type === 'issue' && p.status !== 'active') throw badRequest(`项目"${p.name}"已经结束，请重新选择`);
        const materials = await lockMaterials(trx, b.items.map((i) => i.materialId));
        const stock = await stockOf(trx, b.items.map((i) => i.materialId));
        const lines = b.items.map((i, n) => {
          const m = materials.get(i.materialId);
          if (!m || m.status !== 'active') throw badRequest(`第 ${n + 1} 种物资在物资库里找不到了或者已经合并，请重新选择`);
          const v = toScaled(i.quantity, 3);
          if (v === null) throw badRequest(i.quantity ? `"${fullName(m)}"的数量不对，请填数字，最多 3 位小数` : `"${fullName(m)}"没有填数量`);
          if (v <= 0n) throw badRequest(`"${fullName(m)}"的数量要大于 0`);
          const have = qty(stock(m.id));
          if (b.type === 'issue' && v > have) throw badRequest(have ? `"${fullName(m)}"仓库里只有 ${qtyText(have)} ${m.stock_unit}，不能领 ${qtyText(v)} ${m.stock_unit}` : `"${fullName(m)}"仓库里没有了`);
          return { m, v };
        });
        const docNo = await nextDocNo(trx, b.type === 'issue' ? 'LY' : 'TK');
        const r = await trx
          .insertInto('stock_requests')
          .values({ doc_no: docNo, client_key: b.clientKey, type: b.type, warehouse_id: WAREHOUSE, project_id: p.id, remark: b.remark || null, created_by: auth.userId })
          .executeTakeFirstOrThrow();
        const requestId = Number(r.insertId);
        await trx
          .insertInto('stock_request_items')
          .values(lines.map(({ m, v }) => ({ request_id: requestId, material_id: m.id, name: m.name, spec: m.spec, stock_unit: m.stock_unit, quantity: qtyText(v) })))
          .execute();
        await log(trx, req, 'stock_request', requestId, 'submit', null, 'pending', { type: what });
        return { id: requestId, docNo };
      });
    } catch (err) {
      // 手快点了两次：第二次等第一次存好以后撞上，返回同一张
      const same = isDuplicate(err) ? await existing() : undefined;
      if (same) return { id: same.id, docNo: same.doc_no };
      throw err;
    }
  });

  app.get('/requests/:id', async (req) => {
    const auth = requireUser(req);
    const r = await db.selectFrom('stock_requests').selectAll().where('id', '=', idParam(req)).executeTakeFirst();
    if (!r || !canViewRequest(auth, r)) throw notFound('找不到这张单，或者你没有权限看');
    const [project, people, items, doc, logs] = await Promise.all([
      db.selectFrom('projects').select('name').where('id', '=', r.project_id).executeTakeFirstOrThrow(),
      db.selectFrom('users').select(['id', 'name']).where('id', 'in', [r.created_by, r.handled_by ?? 0]).execute(),
      itemsOf(db, [r.id]),
      db.selectFrom('stock_docs').select('doc_no').where('request_id', '=', r.id).executeTakeFirst(),
      logsOf('stock_request', r.id),
    ]);
    const stock = await stockOf(db, items.map((i) => i.material_id));
    const pending = r.status === 'pending';
    // 等确认的领用单：和项目的用料清单比一下，领超的标出来（D41）
    const usage = pending && r.type === 'issue' ? await listUsage(db, r.project_id) : null;
    const keeper = hasRole(auth, 'warehouse');
    return {
      id: r.id,
      docNo: r.doc_no,
      type: r.type,
      typeLabel: REQUEST_LABELS[r.type],
      status: r.status,
      statusLabel: requestStatus(r),
      project: project.name,
      remark: r.remark,
      creator: people.find((p) => p.id === r.created_by)?.name ?? '',
      createdAt: r.created_at,
      handler: people.find((p) => p.id === r.handled_by)?.name ?? null,
      handledAt: r.handled_at,
      rejectReason: r.reject_reason,
      stockDocNo: doc?.doc_no ?? null,
      items: items.map((i) => ({
        id: i.id,
        materialId: i.material_id,
        name: i.name,
        spec: i.spec,
        unit: i.stock_unit,
        quantity: qtyText(qty(i.quantity)),
        stock: stock(i.material_id),
        short: pending && r.type === 'issue' && qty(i.quantity) > qty(stock(i.material_id)),
        list: usage && listNote(usage, i),
      })),
      can: { confirm: pending && keeper, reject: pending && keeper, cancel: pending && r.created_by === auth.userId },
      logs,
    };
  });

  /** 仓管确认：领用的出库，退库的入库 */
  app.post('/requests/:id/confirm', async (req) => {
    const auth = requireRole(req, 'warehouse');
    return tx(async (trx) => {
      const r = await lockRequest(trx, req);
      assertPending(r);
      const before = await itemsOf(trx, [r.id]);
      await lockMaterials(trx, before.map((i) => i.material_id));
      const items = await itemsOf(trx, [r.id]);
      if (items.some((i, n) => i.material_id !== before[n]!.material_id)) throw conflict('物资刚刚被合并过，请再点一次');
      // 合并物资以后，一张单里可能有两行变成同一种
      const sum = new Map<number, { quantity: bigint; stockUnit: string }>();
      for (const i of items) {
        const s = sum.get(i.material_id);
        sum.set(i.material_id, { quantity: (s?.quantity ?? 0n) + qty(i.quantity), stockUnit: i.stock_unit });
      }
      const sign = r.type === 'issue' ? -1n : 1n;
      const docNo = await moveStock(
        trx,
        { type: r.type === 'issue' ? 'issue_out' : 'return_in', by: auth.userId, projectId: r.project_id, requestId: r.id },
        [...sum].map(([materialId, s]) => ({ materialId, quantity: sign * s.quantity, stockUnit: s.stockUnit })),
      );
      await trx.updateTable('stock_requests').set({ status: 'done', handled_by: auth.userId, handled_at: new Date() }).where('id', '=', r.id).execute();
      await log(trx, req, 'stock_request', r.id, 'confirm', 'pending', 'done', { docNo });
      return { ok: true, docNo };
    });
  });

  app.post('/requests/:id/reject', async (req) => {
    const auth = requireRole(req, 'warehouse');
    const { reason } = parse(reasonSchema, req.body);
    return tx(async (trx) => {
      const r = await lockRequest(trx, req);
      assertPending(r);
      await trx.updateTable('stock_requests').set({ status: 'rejected', handled_by: auth.userId, handled_at: new Date(), reject_reason: reason }).where('id', '=', r.id).execute();
      await log(trx, req, 'stock_request', r.id, 'reject', 'pending', 'rejected', { reason });
      return { ok: true };
    });
  });

  app.post('/requests/:id/cancel', async (req) => {
    const auth = requireUser(req);
    return tx(async (trx) => {
      const r = await lockRequest(trx, req);
      if (r.created_by !== auth.userId) throw forbidden('只有提交人自己能撤销');
      assertPending(r);
      await trx.updateTable('stock_requests').set({ status: 'cancelled', handled_by: auth.userId, handled_at: new Date() }).where('id', '=', r.id).execute();
      await log(trx, req, 'stock_request', r.id, 'cancel', 'pending', 'cancelled');
      return { ok: true };
    });
  });

  // ---------- 盘点 ----------

  async function lockTake(trx: Trx, req: FastifyRequest, status: StocktakeStatus[]): Promise<Take> {
    const t = await trx.selectFrom('stocktakes').selectAll().where('id', '=', idParam(req)).forUpdate().executeTakeFirst();
    if (!t) throw notFound('找不到这张盘点单');
    if (!status.includes(t.status)) throw conflict(`这张盘点单已经是"${TAKE_LABELS[t.status]}"了，请刷新后再看`);
    return t;
  }
  const counted = (dbc: DB | Trx, takeId: number) =>
    dbc
      .selectFrom('stocktake_items as i')
      .innerJoin('users as u', 'u.id', 'i.counted_by')
      .selectAll('i')
      .select('u.name as counter')
      .where('i.stocktake_id', '=', takeId)
      .where('i.actual_qty', 'is not', null)
      .orderBy('i.material_id')
      .execute();
  /** 复核人：总经理、财务、管理员，但开单的、填数的、提交的都不行（B12） */
  const isCounter = (auth: AuthInfo, t: Take, items: Array<{ counted_by: number }>) => t.created_by === auth.userId || t.submitted_by === auth.userId || items.some((i) => i.counted_by === auth.userId);

  app.get('/takes', async (req) => {
    const auth = requireRole(req, ...VIEWERS);
    const { limit, offset } = pageQuery(req);
    const total = await db.selectFrom('stocktakes').select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow();
    const rows = await db
      .selectFrom('stocktakes as t')
      .innerJoin('users as u', 'u.id', 't.created_by')
      .leftJoin('stocktake_items as i', (j) => j.onRef('i.stocktake_id', '=', 't.id').on('i.actual_qty', 'is not', null))
      .select(['t.id', 't.doc_no', 't.status', 't.created_at', 'u.name as creator', sql<number>`count(i.id)`.as('counted'), sql<number>`coalesce(sum(i.actual_qty <> i.book_qty), 0)`.as('different')])
      .groupBy(['t.id', 't.doc_no', 't.status', 't.created_at', 'u.name'])
      .orderBy('t.id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute();
    return {
      total: Number(total.n),
      items: rows.map((t) => ({ id: t.id, docNo: t.doc_no, status: t.status, statusLabel: TAKE_LABELS[t.status], creator: t.creator, createdAt: t.created_at, counted: Number(t.counted), different: Number(t.different) })),
      can: { create: hasRole(auth, 'warehouse') },
    };
  });

  /** 开始盘点。同时只能有一张没完成的，免得同一种物资被调整两次；已经有的直接打开那一张 */
  app.post('/takes', async (req) => {
    const auth = requireRole(req, 'warehouse');
    return tx(async (trx) => {
      await trx.selectFrom('warehouses').select('id').where('id', '=', WAREHOUSE).forUpdate().executeTakeFirstOrThrow();
      const open = await trx.selectFrom('stocktakes').select(['id', 'doc_no']).where('status', 'in', ['counting', 'review']).executeTakeFirst();
      if (open) return { id: open.id, docNo: open.doc_no, existed: true };
      const docNo = await nextDocNo(trx, 'PD');
      const r = await trx.insertInto('stocktakes').values({ doc_no: docNo, warehouse_id: WAREHOUSE, created_by: auth.userId }).executeTakeFirstOrThrow();
      await log(trx, req, 'stocktake', Number(r.insertId), 'create', null, 'counting');
      return { id: Number(r.insertId), docNo, existed: false };
    });
  });

  app.get('/takes/:id', async (req) => {
    const auth = requireRole(req, ...VIEWERS);
    const t = await db.selectFrom('stocktakes').selectAll().where('id', '=', idParam(req)).executeTakeFirst();
    if (!t) throw notFound('找不到这张盘点单');
    const items = await counted(db, t.id);
    // 还在盘的：把账上有货、还没填数的也列出来
    const rest =
      t.status === 'counting'
        ? await db
            .selectFrom('stock as s')
            .innerJoin('materials as m', 'm.id', 's.material_id')
            .select(['m.id', 'm.name', 'm.spec', 'm.stock_unit', 's.quantity'])
            .where('s.warehouse_id', '=', WAREHOUSE)
            .where('s.quantity', '>', '0')
            .where('m.id', 'not in', [0, ...items.map((i) => i.material_id)])
            .orderBy('m.name_py')
            .orderBy('m.id')
            .execute()
        : [];
    const [people, doc, logs] = await Promise.all([
      db.selectFrom('users').select(['id', 'name']).where('id', 'in', [t.created_by, t.submitted_by ?? 0, t.reviewed_by ?? 0]).execute(),
      db.selectFrom('stock_docs').select('doc_no').where('stocktake_id', '=', t.id).executeTakeFirst(),
      logsOf('stocktake', t.id),
    ]);
    const nameOf = (uid: number | null) => people.find((p) => p.id === uid)?.name ?? null;
    const keeper = hasRole(auth, 'warehouse');
    const reviewer = t.status === 'review' && hasRole(auth, 'gm', 'finance');
    const self = isCounter(auth, t, items);
    return {
      id: t.id,
      docNo: t.doc_no,
      status: t.status,
      statusLabel: TAKE_LABELS[t.status],
      version: t.version,
      creator: nameOf(t.created_by),
      createdAt: t.created_at,
      submitter: nameOf(t.submitted_by),
      submittedAt: t.submitted_at,
      reviewer: t.status === 'done' ? nameOf(t.reviewed_by) : null,
      reviewedAt: t.status === 'done' ? t.reviewed_at : null,
      returnReason: t.status === 'counting' ? t.return_reason : null,
      voidReason: t.void_reason,
      stockDocNo: doc?.doc_no ?? null,
      items: items.map((i) => {
        const diff = qty(i.actual_qty!) - qty(i.book_qty);
        return {
          materialId: i.material_id,
          name: i.name,
          spec: i.spec,
          unit: i.stock_unit,
          book: qtyText(qty(i.book_qty)),
          actual: qtyText(qty(i.actual_qty!)),
          diff: `${diff > 0n ? '+' : ''}${qtyText(diff)}`,
          reason: i.reason ?? '',
          counter: i.counter,
        };
      }),
      rest: rest.map((m) => ({ materialId: m.id, name: m.name, spec: m.spec, unit: m.stock_unit, book: qtyText(qty(m.quantity)) })),
      can: {
        count: t.status === 'counting' && keeper,
        void: ['counting', 'review'].includes(t.status) && keeper,
        review: reviewer && !self,
      },
      /** 有复核角色，但自己参与了盘点 */
      selfCounted: reviewer && self,
      logs,
    };
  });

  /** 边盘边存。账面数取填数这一刻的，差异就不会受之后出入库的影响 */
  app.put('/takes/:id/items', async (req) => {
    const auth = requireRole(req, 'warehouse');
    const b = parse(countSchema, req.body);
    if (new Set(b.items.map((i) => i.materialId)).size !== b.items.length) throw badRequest('同一种物资只能填一次');
    return tx(async (trx) => {
      const t = await lockTake(trx, req, ['counting']);
      const materials = await lockMaterials(trx, b.items.map((i) => i.materialId));
      const stock = await stockOf(trx, b.items.map((i) => i.materialId));
      const old = new Map((await trx.selectFrom('stocktake_items').select(['id', 'material_id']).where('stocktake_id', '=', t.id).execute()).map((i) => [i.material_id, i.id]));
      for (const i of b.items) {
        const m = materials.get(i.materialId);
        if (!m || m.status !== 'active') throw badRequest('有一种物资已经合并或找不到了，请刷新后再填');
        const itemId = old.get(m.id);
        const reason = i.reason === undefined ? {} : { reason: i.reason || null };
        if (i.actual === undefined) {
          if (itemId) await trx.updateTable('stocktake_items').set(reason).where('id', '=', itemId).execute();
          continue;
        }
        const actual = i.actual ? toScaled(i.actual, 3) : null;
        if (i.actual && actual === null) throw badRequest(`"${fullName(m)}"的实盘数请填数字，最多 3 位小数`);
        const row = {
          name: m.name,
          spec: m.spec,
          stock_unit: m.stock_unit,
          book_qty: stock(m.id),
          actual_qty: actual === null ? null : qtyText(actual),
          counted_by: auth.userId,
          counted_at: new Date(),
          ...reason,
        };
        if (itemId) await trx.updateTable('stocktake_items').set(row).where('id', '=', itemId).execute();
        else if (actual !== null) await trx.insertInto('stocktake_items').values({ stocktake_id: t.id, material_id: m.id, ...row }).execute();
      }
      return { ok: true, items: b.items.map((i) => ({ materialId: i.materialId, book: stock(i.materialId) })) };
    });
  });

  app.post('/takes/:id/submit', async (req) => {
    const auth = requireRole(req, 'warehouse');
    return tx(async (trx) => {
      const t = await lockTake(trx, req, ['counting']);
      const items = await counted(trx, t.id);
      if (!items.length) throw badRequest('还没有填实盘数');
      await trx
        .updateTable('stocktakes')
        .set({ status: 'review', version: t.version + 1, submitted_by: auth.userId, submitted_at: new Date() })
        .where('id', '=', t.id)
        .execute();
      await log(trx, req, 'stocktake', t.id, 'review', 'counting', 'review', { counted: items.length });
      return { ok: true };
    });
  });

  async function reviewable(trx: Trx, req: FastifyRequest, auth: AuthInfo, version: number) {
    const t = await lockTake(trx, req, ['review']);
    if (t.version !== version) throw conflict('这张盘点单刚刚重新提交过，请刷新后再看');
    const items = await counted(trx, t.id);
    if (isCounter(auth, t, items)) throw forbidden('不能复核自己做的盘点，请让总经理、财务或管理员里的其他人来复核');
    return { t, items };
  }

  /** 复核通过：按差异调整库存，生成盘点调整单 */
  app.post('/takes/:id/approve', async (req) => {
    const auth = requireRole(req, 'gm', 'finance');
    const { version } = parse(z.object({ version: z.number().int() }), req.body);
    return tx(async (trx) => {
      const { t, items } = await reviewable(trx, req, auth, version);
      const lines = items.map((i) => ({ materialId: i.material_id, quantity: qty(i.actual_qty!) - qty(i.book_qty), stockUnit: i.stock_unit })).filter((l) => l.quantity !== 0n);
      let docNo: string | null = null;
      if (lines.length) {
        try {
          docNo = await moveStock(trx, { type: 'stocktake', by: auth.userId, stocktakeId: t.id }, lines);
        } catch (err) {
          if (err instanceof AppError && err.status === 409) throw conflict(`${err.message}。盘点以后又出过库，请点"退回重盘"，让仓管把这一种再数一遍`);
          throw err;
        }
      }
      await trx.updateTable('stocktakes').set({ status: 'done', reviewed_by: auth.userId, reviewed_at: new Date() }).where('id', '=', t.id).execute();
      await log(trx, req, 'stocktake', t.id, 'approve', 'review', 'done', { docNo, adjusted: lines.length });
      return { ok: true, docNo };
    });
  });

  app.post('/takes/:id/return', async (req) => {
    const auth = requireRole(req, 'gm', 'finance');
    const { version, reason } = parse(reasonSchema.extend({ version: z.number().int() }), req.body);
    return tx(async (trx) => {
      const { t } = await reviewable(trx, req, auth, version);
      await trx.updateTable('stocktakes').set({ status: 'counting', return_reason: reason, reviewed_by: auth.userId, reviewed_at: new Date() }).where('id', '=', t.id).execute();
      await log(trx, req, 'stocktake', t.id, 'return', 'review', 'counting', { reason });
      return { ok: true };
    });
  });

  app.post('/takes/:id/void', async (req) => {
    const auth = requireRole(req, 'warehouse');
    const { reason } = parse(reasonSchema, req.body);
    return tx(async (trx) => {
      const t = await lockTake(trx, req, ['counting', 'review']);
      await trx.updateTable('stocktakes').set({ status: 'voided', voided_by: auth.userId, voided_at: new Date(), void_reason: reason }).where('id', '=', t.id).execute();
      await log(trx, req, 'stocktake', t.id, 'void', t.status, 'voided', { reason });
      return { ok: true };
    });
  });
}

// ---------- 待办 ----------

/** 待确认领用、待复核、低库存只在待办里，不发微信（B11） */
export async function stockTodos(db: DB, auth: AuthInfo) {
  const items: Array<{ key: string; title: string; detail?: string | null; link: string; level: 'normal' | 'warn' }> = [];
  const keeper = hasRole(auth, 'warehouse');
  if (keeper) {
    const r = await db.selectFrom('stock_requests').select(sql<number>`count(*)`.as('n')).where('status', '=', 'pending').executeTakeFirstOrThrow();
    if (Number(r.n)) items.push({ key: 'stock_requests', title: `${r.n} 张领用、退库等你确认`, detail: '货点清了再确认', link: '/stock/requests?scope=all&status=pending', level: 'normal' });
  }
  const open = keeper || hasRole(auth, 'gm', 'finance') ? await db.selectFrom('stocktakes').selectAll().where('status', 'in', ['counting', 'review']).executeTakeFirst() : undefined;
  if (open?.status === 'counting' && keeper) {
    items.push({
      key: `stocktake_${open.id}`,
      title: open.return_reason ? '盘点被退回，要重新数' : '有一张盘点还没做完',
      detail: open.return_reason ? `原因：${open.return_reason}` : open.doc_no,
      link: `/stocktakes/${open.id}`,
      level: open.return_reason ? 'warn' : 'normal',
    });
  }
  if (open?.status === 'review' && hasRole(auth, 'gm', 'finance')) {
    const own = await db.selectFrom('stocktake_items').select('id').where('stocktake_id', '=', open.id).where('actual_qty', 'is not', null).where('counted_by', '=', auth.userId).limit(1).executeTakeFirst();
    if (!own && open.created_by !== auth.userId && open.submitted_by !== auth.userId) {
      items.push({ key: `stocktake_${open.id}`, title: '盘点等你复核', detail: open.doc_no, link: `/stocktakes/${open.id}`, level: 'normal' });
    }
  }
  if (hasRole(auth, 'warehouse', 'buyer')) {
    const low = await db
      .selectFrom('materials as m')
      .leftJoin('stock as s', (j) => j.onRef('s.material_id', '=', 'm.id').on('s.warehouse_id', '=', WAREHOUSE))
      .select(sql<number>`count(*)`.as('n'))
      .where('m.status', '=', 'active')
      .where(lowStock)
      .executeTakeFirstOrThrow();
    if (Number(low.n)) items.push({ key: 'low_stock', title: `${low.n} 种物资库存不多了`, detail: '到了或低于设的低库存线', link: '/stock?filter=low', level: 'warn' });
  }
  return items;
}
