import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql, type ExpressionBuilder, type Selectable, type Transaction, type Updateable } from 'kysely';
import { z } from 'zod';
import { hasRole, requireRole, requireUser } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import type { DB } from '../db/index.js';
import type { Database, OrderContent, OrderStatus, PurchaseOrdersTable } from '../db/schema.js';
import { MAX_FILE, saveAttachment, storageOrFail } from '../files/attachments.js';
import type { FileStorage } from '../files/storage.js';
import { addDays, daysUntil, todayCN } from '../lib/dates.js';
import { fromScaled, toScaled, trimDecimal } from '../lib/decimal.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam, pageQuery } from '../lib/params.js';
import type { SecretBox } from '../lib/secretbox.js';
import { cleanText, isDuplicate, materialKey } from '../lib/text.js';
import { parse } from '../lib/validate.js';
import { APPROVED_STATUSES } from '../materials/prices.js';
import type { Conn } from '../materials/service.js';
import { notifyOrder } from '../notify/messages.js';
import { paymentOf } from '../payments/service.js';
import { listUsage, purchaseNote } from '../projects/list.js';
import { EXCEPTION_LABELS, hasOpenException, isAwaiting, overdueDays, receivingOf } from '../receiving/service.js';
import { qtyText, qty, stockOf } from '../stock/service.js';
import { SUPPLIER_STATUS_LABELS } from '../suppliers/service.js';
import {
  canSeePapers,
  assertSupplierUsable,
  canView,
  canViewAll,
  change,
  checkHandoff,
  checkSubmit,
  compareMap,
  contentSchema,
  draftTotals,
  emptyContent,
  fullName,
  headerOf,
  isEditing,
  lockOrder,
  nextDocNo,
  ORDER_STATUS_LABELS,
  permissions,
  resolveContent,
  stale,
  unitKeyOf,
  UNRECEIVED,
  WAREHOUSE_STATUSES,
  yuan,
  type Compare,
} from './service.js';

type Order = Selectable<PurchaseOrdersTable>;
type Trx = Transaction<Database>;

export const ORDER_FILE = 'order_contract';

const ACTION_LABELS: Record<string, string> = {
  handoff: '交给采购员补充',
  submit: '提交审批',
  approve: '批准',
  reject: '驳回',
  withdraw: '撤回（还没审批）',
  revise: '撤回修改',
  void: '作废',
  update_delivery: '修改到货信息',
  add_file: '上传合同或报价单',
  void_file: '作废附件',
  pay: '登记付款',
  void_payment: '作废付款登记',
  add_receipt: '上传回单',
  void_receipt: '作废回单',
  receive: '到货验收',
  void_delivery: '作废验收',
  shortage: '登记数量不足',
  exception_method: '选择处理方式',
  refund: '登记退款到账',
  void_refund: '作废退款登记',
  add_invoice: '上传发票',
  void_invoice: '作废发票',
  invoices_done: '确认发票已全部上传',
  invoices_undone: '取消"发票已全部上传"',
  done: '单据完成',
  rate: '给供应商评分',
};

const reasonSchema = (label: string) =>
  z.object({
    reason: z
      .string(`请写明${label}`)
      .transform(cleanText)
      .pipe(z.string().min(1, `请写明${label}`).max(200, `${label}最多 200 个字`)),
  });
const clientKeySchema = z.string('请刷新页面后重试').regex(/^[\w-]{8,40}$/, '请刷新页面后重试');
const saveSchema = z.object({ rev: z.number('请刷新页面后重试').int(), content: contentSchema });
const versionSchema = z.object({ version: z.number('请刷新页面后重试').int().positive() });

async function itemsOf(db: Conn, orderId: number, version: number) {
  return db
    .selectFrom('purchase_order_items')
    .selectAll()
    .where('order_id', '=', orderId)
    .where('version', '=', version)
    .orderBy('line_no')
    .execute();
}

interface Flags {
  urgent: boolean;
  newSupplier: boolean;
  overRise: boolean;
  /** 涨得最多的那一项 */
  maxPct: string | null;
}
/** 有新供应商、涨价超过 10%、加急的，必须单张打开看 */
const needsSingle = (f: Flags) => f.urgent || f.newSupplier || f.overRise;

function flagsOf(o: { urgent: number }, supplierStatus: string | undefined, lines: Array<{ unitPrice: string; compare: Compare | null }>): Flags {
  let max: { pct: string; ratio: number } | null = null;
  let overRise = false;
  for (const l of lines) {
    if (!l.compare || !toScaled(l.unitPrice, 6)) continue;
    const c = change(l.unitPrice, l.compare.last);
    if (c.over) overRise = true;
    if (!max || Number(c.pct) > max.ratio) max = { pct: c.pct, ratio: Number(c.pct) };
  }
  return { urgent: !!o.urgent, newSupplier: supplierStatus === 'new', overRise, maxPct: max?.pct ?? null };
}

export async function orderRoutes(app: FastifyInstance, opts: { db: DB; storage: FileStorage | null; box: SecretBox }) {
  const { db, storage, box } = opts;

  const update = (trx: Trx, o: Order, set: Updateable<PurchaseOrdersTable>) =>
    trx
      .updateTable('purchase_orders')
      .set({ ...set, rev: o.rev + 1 })
      .where('id', '=', o.id)
      .execute();
  const log = (trx: Trx, req: FastifyRequest, o: Order, action: string, to: OrderStatus | null, detail?: Record<string, unknown>) =>
    writeLog(trx, {
      targetType: 'order',
      targetId: o.id,
      action,
      operatorId: req.auth!.userId,
      fromStatus: to ? o.status : null,
      toStatus: to,
      detail,
      ip: req.ip,
    });

  // ---------- 填单 ----------

  /** 打开填单页时要的东西：上次填的内容、常用的物资和供应商 */
  app.get('/form', async (req) => {
    const auth = requireUser(req);
    const since = new Date(Date.now() - 180 * 86400_000);
    const [prefs, suppliers, materials] = await Promise.all([
      db
        .selectFrom('user_prefs as u')
        .leftJoin('projects as p', (j) => j.onRef('p.id', '=', 'u.project_id').on('p.status', '=', 'active'))
        .select(['p.id as project_id', 'p.name as project', 'u.delivery_type', 'u.address', 'u.receiver'])
        .where('u.user_id', '=', auth.userId)
        .executeTakeFirst(),
      db
        .selectFrom('purchase_orders as o')
        .innerJoin('suppliers as s', 's.id', 'o.supplier_id')
        .select(['s.id', 's.name', 's.status', sql<number>`count(*)`.as('n')])
        .where('o.submitted_by', '=', auth.userId)
        .where('o.submitted_at', '>', since)
        .where('s.status', 'in', ['new', 'normal'])
        .groupBy(['s.id', 's.name', 's.status'])
        .orderBy('n', 'desc')
        .limit(8)
        .execute(),
      db
        .selectFrom('purchase_orders as o')
        .innerJoin('purchase_order_items as i', (j) => j.onRef('i.order_id', '=', 'o.id').onRef('i.version', '=', 'o.version'))
        .innerJoin('materials as m', 'm.id', 'i.material_id')
        .select(['m.id', 'm.name', 'm.spec', 'm.category', 'm.price_unit', 'm.stock_unit', 'm.units_per_stock', sql<number>`count(*)`.as('n')])
        .where('o.submitted_by', '=', auth.userId)
        .where('o.submitted_at', '>', since)
        .groupBy(['m.id', 'm.name', 'm.spec', 'm.category', 'm.price_unit', 'm.stock_unit', 'm.units_per_stock'])
        .orderBy('n', 'desc')
        .limit(12)
        .execute(),
    ]);
    const stock = await stockOf(db, materials.map((m) => m.id));
    return {
      prefs: prefs
        ? {
            project: prefs.project_id ? { id: prefs.project_id, name: prefs.project } : null,
            deliveryType: prefs.delivery_type,
            address: prefs.address ?? '',
            receiver: prefs.receiver ?? '',
          }
        : null,
      suppliers: suppliers.map((s) => ({ id: s.id, name: s.name, status: s.status, statusLabel: SUPPLIER_STATUS_LABELS[s.status] })),
      materials: materials.map((m) => ({
        id: m.id,
        name: m.name,
        spec: m.spec,
        category: m.category,
        priceUnit: m.price_unit,
        stockUnit: m.stock_unit,
        unitsPerStock: trimDecimal(m.units_per_stock),
        lastPrice: null,
        stock: stock(m.id),
      })),
      filesEnabled: storage !== null,
    };
  });

  /** 一种或几种物资的价格对比，还有仓库里有多少，填单时用 */
  app.get('/compare', async (req) => {
    requireUser(req);
    const ids = String((req.query as { ids?: string }).ids ?? '')
      .split(',')
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
      .slice(0, 50);
    const stock = await stockOf(db, ids);
    return { items: Object.fromEntries(await compareMap(db, ids)), stock: Object.fromEntries(ids.map((id) => [id, stock(id)])) };
  });

  async function createDraft(auth: AuthInfo, clientKey: string, content: OrderContent): Promise<{ id: number; rev: number; existed: boolean }> {
    const r = await resolveContent(db, content);
    try {
      const ins = await db
        .insertInto('purchase_orders')
        .values({ client_key: clientKey, created_by: auth.userId, draft: JSON.stringify(r.content), ...headerOf(r) })
        .executeTakeFirstOrThrow();
      return { id: Number(ins.insertId), rev: 1, existed: false };
    } catch (err) {
      if (!isDuplicate(err)) throw err;
      // 上一次其实已经建好了，只是手机没收到回复
      const old = await db
        .selectFrom('purchase_orders')
        .select(['id', 'rev', 'deleted_at'])
        .where('created_by', '=', auth.userId)
        .where('client_key', '=', clientKey)
        .executeTakeFirstOrThrow();
      if (old.deleted_at) throw notFound('这张草稿已经删除了');
      return { id: old.id, rev: old.rev, existed: true };
    }
  }

  app.post('/', async (req) => {
    const auth = requireUser(req);
    const b = parse(z.object({ clientKey: clientKeySchema, content: contentSchema }), req.body);
    return createDraft(auth, b.clientKey, b.content);
  });

  function assertEditable(auth: AuthInfo, o: Order, rev: number) {
    if (!isEditing(o.status)) throw stale(o);
    if (!permissions(auth, o).edit) throw forbidden();
    if (o.rev !== rev) throw conflict('这张单刚刚在别处改过，请重新打开再填', { rev: o.rev });
  }

  /** 自动保存 */
  app.put('/:id', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    const b = parse(saveSchema, req.body);
    return db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id, auth);
      assertEditable(auth, o, b.rev);
      const r = await resolveContent(trx, b.content);
      await update(trx, o, { draft: JSON.stringify(r.content), ...headerOf(r) });
      return { rev: o.rev + 1 };
    });
  });

  async function rememberPrefs(trx: Trx, userId: number, c: OrderContent) {
    const v = { project_id: c.projectId, delivery_type: c.deliveryType, address: c.address || null, receiver: c.receiver || null };
    await trx
      .insertInto('user_prefs')
      .values({ user_id: userId, ...v })
      .onDuplicateKeyUpdate(v)
      .execute();
  }

  app.post('/:id/handoff', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    const b = parse(saveSchema, req.body);
    return db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id, auth);
      assertEditable(auth, o, b.rev);
      if (!permissions(auth, o).handoff) throw badRequest('只有草稿能交给采购员补充');
      const r = await resolveContent(trx, b.content);
      checkHandoff(r, b.content);
      const orderNo = o.order_no ?? (await nextDocNo(trx, 'CG'));
      await update(trx, o, { status: 'to_fill', order_no: orderNo, draft: JSON.stringify(r.content), ...headerOf(r) });
      await rememberPrefs(trx, auth.userId, r.content);
      await log(trx, req, o, 'handoff', 'to_fill');
      await notifyOrder(trx, id, 'to_fill');
      return { orderNo };
    });
  });

  /** 同一项目 7 天内买过同样的物资：提交前提醒，不拦截（D3） */
  async function recentSame(db2: Conn, orderId: number, projectId: number, materialIds: number[]) {
    const rows = await db2
      .selectFrom('purchase_orders as o')
      .innerJoin('purchase_order_items as i', (j) => j.onRef('i.order_id', '=', 'o.id').onRef('i.version', '=', 'o.version'))
      .innerJoin('users as u', 'u.id', 'o.created_by')
      .select(['o.submitted_at', 'i.name', 'i.spec', 'i.quantity', 'i.stock_unit', 'u.name as user'])
      .where('o.project_id', '=', projectId)
      .where('o.id', '!=', orderId)
      .where('o.status', 'in', ['pending', 'revising', ...APPROVED_STATUSES])
      .where('o.submitted_at', '>=', new Date(Date.now() - 7 * 86400_000))
      .where('i.material_id', 'in', materialIds)
      .orderBy('o.submitted_at', 'desc')
      .limit(20)
      .execute();
    return rows.map((r) => ({ date: todayCN(r.submitted_at!), user: r.user, material: fullName(r), quantity: `${trimDecimal(r.quantity)} ${r.stock_unit}` }));
  }

  app.post('/:id/submit', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    const b = parse(saveSchema.extend({ confirmDuplicate: z.boolean().default(false) }), req.body);
    return db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id, auth);
      assertEditable(auth, o, b.rev);
      const r = await resolveContent(trx, b.content, true);
      const { lines, freight, discount, total } = checkSubmit(r, b.content);
      const ids = lines.map((l) => l.id);
      if (!b.confirmDuplicate) {
        const duplicates = await recentSame(trx, id, r.project!.id, ids);
        if (duplicates.length) throw conflict('这个项目 7 天内买过同样的物资', { duplicates });
      }
      const compare = await compareMap(trx, ids);
      const version = o.version + 1;
      await trx
        .insertInto('purchase_order_items')
        .values(
          lines.map((l, n) => {
            const c = compare.get(l.id);
            return {
              order_id: id,
              version,
              line_no: n + 1,
              material_id: l.id,
              name: l.name,
              spec: l.spec,
              price_unit: l.priceUnit,
              stock_unit: l.stockUnit,
              units_per_stock: l.unitsPerStock,
              quantity: fromScaled(l.quantity, 3),
              price_quantity: fromScaled(l.priceQuantity, 9),
              unit_price: fromScaled(l.price, 6),
              amount: Number(l.amount),
              last_price: c?.last ?? null,
              last_date: c?.lastDate ?? null,
              last_supplier: c?.lastSupplier ?? null,
            };
          }),
        )
        .execute();
      const orderNo = o.order_no ?? (await nextDocNo(trx, 'CG'));
      await update(trx, o, {
        ...headerOf(r),
        freight: Number(freight),
        discount: Number(discount),
        total: Number(total),
        status: 'pending',
        order_no: orderNo,
        version,
        draft: null,
        submitted_by: auth.userId,
        submitted_at: new Date(),
        approved_by: null,
        approved_at: null,
        approved_amount: null,
        reject_reason: null,
      });
      if (o.status === 'draft') await rememberPrefs(trx, auth.userId, r.content);
      await log(trx, req, o, 'submit', 'pending', { version, total: yuan(total), supplier: r.supplier!.name });
      await notifyOrder(trx, id, 'pending');
      return { orderNo };
    });
  });

  /** 从没提交过的草稿可以自己删（D5）。只做标记，数据库里不删。 */
  app.post('/:id/delete', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    await db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id, auth);
      if (!permissions(auth, o).remove) throw badRequest('提交过的单不能删除，只能作废');
      await update(trx, o, { deleted_at: new Date() });
    });
    return { ok: true };
  });

  /** 再来一单：复制项目、供应商、物资、单价和数量，日期按上次的间隔往后推 */
  app.post('/:id/copy', async (req) => {
    const auth = requireUser(req);
    const { clientKey } = parse(z.object({ clientKey: clientKeySchema }), req.body);
    const o = await db.selectFrom('purchase_orders').selectAll().where('id', '=', idParam(req)).where('deleted_at', 'is', null).executeTakeFirst();
    if (!o || !canView(auth, o)) throw notFound('找不到这张单');
    if (!permissions(auth, o).copy) throw forbidden('草稿不用复制，直接接着填就行');
    const from = await contentOf(db, o);
    const project = o.project_id ? await db.selectFrom('projects').select('status').where('id', '=', o.project_id).executeTakeFirst() : null;
    const supplier = o.supplier_id ? await db.selectFrom('suppliers').select('status').where('id', '=', o.supplier_id).executeTakeFirst() : null;
    const lead = o.expected_on ? Math.max(0, daysUntil(o.expected_on, todayCN(o.submitted_at ?? o.created_at))) : null;
    return createDraft(auth, clientKey, {
      ...from,
      // 优惠是那一次谈的，不带过来
      discount: '0',
      projectId: project?.status === 'active' ? from.projectId : null,
      supplierId: supplier && ['new', 'normal'].includes(supplier.status) ? from.supplierId : null,
      expectedOn: lead === null ? null : addDays(todayCN(), lead),
      urgent: false,
      urgentReason: '',
      remark: '',
    });
  });

  /** 单据现在的内容，变成填单页能用的样子 */
  async function contentOf(db2: Conn, o: Order): Promise<OrderContent> {
    if (o.draft) return { ...emptyContent(), ...o.draft };
    const items = await itemsOf(db2, o.id, o.version);
    return {
      projectId: o.project_id,
      supplierId: o.supplier_id,
      items: items.map((i) => ({ materialId: i.material_id, unitPrice: trimDecimal(i.unit_price, 2), quantity: trimDecimal(i.quantity), unitKey: '' })),
      freight: fromScaled(BigInt(o.freight), 2),
      discount: fromScaled(BigInt(o.discount), 2),
      expectedOn: o.expected_on,
      deliveryType: o.delivery_type,
      address: o.address ?? '',
      receiver: o.receiver ?? '',
      remark: o.remark ?? '',
      urgent: !!o.urgent,
      urgentReason: o.urgent_reason ?? '',
    };
  }

  // ---------- 审批 ----------

  /** 待审批单据的明细和价格对比。涨跌按"现在"的历史价格算，不用提交时的。 */
  async function pendingLines(db2: Conn, o: Pick<Order, 'id' | 'version'>) {
    const items = await itemsOf(db2, o.id, o.version);
    const compare = await compareMap(
      db2,
      items.map((i) => i.material_id),
    );
    return items.map((i) => ({ item: i, unitPrice: trimDecimal(i.unit_price, 2), compare: compare.get(i.material_id) ?? null }));
  }

  /** 给总经理和管理员的待审批列表，加急的在最前面，其余先提交的在前 */
  app.get('/pending', async (req) => {
    const auth = requireRole(req, 'gm');
    const rows = await db
      .selectFrom('purchase_orders as o')
      .innerJoin('projects as p', 'p.id', 'o.project_id')
      .innerJoin('suppliers as s', 's.id', 'o.supplier_id')
      .innerJoin('users as u', 'u.id', 'o.created_by')
      .select(['o.id', 'o.order_no', 'o.version', 'o.summary', 'o.total', 'o.urgent', 'o.submitted_at', 'o.created_by', 'o.submitted_by', 'o.status', 'o.project_id'])
      .select(['p.name as project', 's.name as supplier', 's.status as supplier_status', 'u.name as creator'])
      .where('o.status', '=', 'pending')
      .orderBy('o.urgent', 'desc')
      .orderBy('o.submitted_at')
      .limit(200)
      .execute();
    const items = [];
    const usages = new Map(await Promise.all([...new Set(rows.map((o) => o.project_id!))].map(async (id) => [id, await listUsage(db, id)] as const)));
    for (const o of rows) {
      const lines = await pendingLines(db, o);
      const flags = flagsOf(o, o.supplier_status, lines);
      const usage = usages.get(o.project_id!);
      const can = permissions(auth, o);
      items.push({
        id: o.id,
        orderNo: o.order_no,
        version: o.version,
        summary: o.summary,
        project: o.project,
        supplier: o.supplier,
        creator: o.creator,
        total: yuan(o.total),
        submittedAt: o.submitted_at,
        flags,
        /** 有材料买得比项目清单多 */
        overList: !!usage && lines.some((l) => purchaseNote(usage, l.item).over !== null),
        batch: can.approve && !needsSingle(flags),
      });
    }
    return { items };
  });

  async function decide(req: FastifyRequest, id: number, version: number, act: { approve: true; batch: boolean } | { approve: false; reason: string }) {
    const auth = requireRole(req, 'gm');
    await db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id, auth);
      if (o.status !== 'pending') throw stale(o);
      if (o.version !== version) throw conflict('这张单重新提交过，内容可能变了，请刷新后再看');
      if (!permissions(auth, o).approve) throw forbidden();
      const supplier = await trx.selectFrom('suppliers').selectAll().where('id', '=', o.supplier_id!).forUpdate().executeTakeFirstOrThrow();
      const lines = await pendingLines(trx, o);
      const flags = flagsOf(o, supplier.status, lines);
      const now = new Date();
      const snapshot = {
        orderNo: o.order_no,
        version,
        projectId: o.project_id,
        supplier: { id: supplier.id, name: supplier.name, status: supplier.status },
        items: lines.map(({ item: i, unitPrice, compare }) => ({
          materialId: i.material_id,
          name: i.name,
          spec: i.spec,
          unitPrice,
          priceUnit: i.price_unit,
          quantity: trimDecimal(i.quantity),
          stockUnit: i.stock_unit,
          unitsPerStock: trimDecimal(i.units_per_stock),
          amount: yuan(i.amount),
          compare,
        })),
        freight: yuan(o.freight),
        discount: yuan(o.discount),
        total: yuan(o.total),
        expectedOn: o.expected_on,
        deliveryType: o.delivery_type,
        address: o.address,
        receiver: o.receiver,
        urgent: !!o.urgent,
        urgentReason: o.urgent_reason,
        flags,
      };
      const record = { order_id: id, version, approver_id: auth.userId, snapshot: JSON.stringify(snapshot) };

      if (!act.approve) {
        await trx.insertInto('order_approvals').values({ ...record, action: 'reject', reason: act.reason, is_batch: 0 }).execute();
        // 驳回后接着填：把内容放回草稿
        await update(trx, o, { status: 'rejected', reject_reason: act.reason, draft: JSON.stringify(await contentOf(trx, o)) });
        await log(trx, req, o, 'reject', 'rejected', { version, reason: act.reason });
        await notifyOrder(trx, id, 'rejected');
        return;
      }

      assertSupplierUsable(supplier);
      if (act.batch && needsSingle(flags)) {
        const why = [flags.urgent && '加急', flags.newSupplier && '新供应商', flags.overRise && '涨价超过 10%'].filter(Boolean).join('、');
        throw badRequest(`${why}，要单张打开看`);
      }
      for (const { item, compare } of lines) {
        await trx
          .updateTable('purchase_order_items')
          .set({ last_price: compare?.last ?? null, last_date: compare?.lastDate ?? null, last_supplier: compare?.lastSupplier ?? null })
          .where('id', '=', item.id)
          .execute();
      }
      await trx.insertInto('order_approvals').values({ ...record, action: 'approve', reason: null, is_batch: act.batch ? 1 : 0 }).execute();
      await update(trx, o, { status: 'to_pay', approved_by: auth.userId, approved_at: now, approved_amount: o.total });
      if (supplier.status === 'new') {
        await trx
          .updateTable('suppliers')
          .set({ status: 'normal', approved_at: now, status_by: auth.userId, status_at: now })
          .where('id', '=', supplier.id)
          .execute();
        await writeLog(trx, {
          targetType: 'supplier',
          targetId: supplier.id,
          action: 'approved_by_order',
          operatorId: auth.userId,
          fromStatus: 'new',
          toStatus: 'normal',
          detail: { orderNo: o.order_no },
          ip: req.ip,
        });
      }
      await log(trx, req, o, 'approve', 'to_pay', { version, total: yuan(o.total), batch: act.batch });
      await notifyOrder(trx, id, 'to_pay');
      await notifyOrder(trx, id, 'approved');
    });
  }

  app.post('/:id/approve', async (req) => {
    const { version } = parse(versionSchema, req.body);
    await decide(req, idParam(req), version, { approve: true, batch: false });
    return { ok: true };
  });

  app.post('/:id/reject', async (req) => {
    const b = parse(versionSchema.extend(reasonSchema('驳回原因').shape), req.body);
    await decide(req, idParam(req), b.version, { approve: false, reason: b.reason });
    return { ok: true };
  });

  /** 批量批准：每张单各自成功或失败，一张出问题不影响别的 */
  app.post('/batch-approve', async (req) => {
    requireRole(req, 'gm');
    const { items } = parse(
      z.object({ items: z.array(versionSchema.extend({ id: z.number().int().positive() })).min(1, '请先勾选单据').max(100, '一次最多批准 100 张') }),
      req.body,
    );
    const failed: Array<{ id: number; error: string }> = [];
    let approved = 0;
    for (const { id, version } of items) {
      try {
        await decide(req, id, version, { approve: true, batch: true });
        approved++;
      } catch (err) {
        if (!(err instanceof AppError)) req.log.error(err);
        failed.push({ id, error: err instanceof AppError ? err.message : '服务器出了点问题，请单独打开再试' });
      }
    }
    return { approved, failed };
  });

  // ---------- 提交以后、付款之前 ----------

  /** 撤回：还没审批的，或者已批准还没付款的。改完都要重新提交审批（B8） */
  app.post('/:id/revise', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    await db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id, auth);
      const pending = o.status === 'pending';
      if (!pending && o.status !== 'to_pay') throw stale(o);
      if (!permissions(auth, o).revise) throw forbidden(pending ? '还没审批的单，只有提交的人能撤回' : undefined);
      await update(trx, o, { status: 'revising', draft: JSON.stringify(await contentOf(trx, o)), approved_by: null, approved_at: null, approved_amount: null });
      await log(trx, req, o, pending ? 'withdraw' : 'revise', 'revising', { version: o.version });
    });
    return { ok: true };
  });

  app.post('/:id/void', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    const { reason } = parse(reasonSchema('作废原因'), req.body);
    await db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id, auth);
      if (o.status === 'draft') throw badRequest('草稿没有提交过，直接删除就行');
      const can = permissions(auth, o);
      if (!can.void) {
        if (o.created_by === auth.userId || hasRole(auth, 'gm')) throw stale(o);
        throw forbidden();
      }
      await update(trx, o, { status: 'voided', voided_by: auth.userId, voided_at: new Date(), void_reason: reason });
      await log(trx, req, o, 'void', 'voided', { reason });
    });
    return { ok: true };
  });

  /** 预计到货日、收货地点、收货人随时可以改，不用重新审批（B8） */
  app.put('/:id/delivery', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    const b = parse(contentSchema.pick({ expectedOn: true, deliveryType: true, address: true, receiver: true }), req.body);
    if (!b.expectedOn) throw badRequest('请选择预计到货日');
    if (b.deliveryType === 'site' && !b.address) throw badRequest('送到项目现场的，请填写收货地点');
    if (!b.receiver) throw badRequest('请填写收货人');
    await db.transaction().execute(async (trx) => {
      const o = await lockOrder(trx, id, auth);
      if (!permissions(auth, o).delivery) {
        if (o.created_by === auth.userId || hasRole(auth, 'buyer')) throw stale(o);
        throw forbidden();
      }
      const next = { expected_on: b.expectedOn, delivery_type: b.deliveryType, address: b.address || null, receiver: b.receiver };
      const changes = Object.fromEntries(
        Object.entries(next)
          .filter(([k, v]) => o[k as keyof typeof next] !== v)
          .map(([k, v]) => [k, [o[k as keyof typeof next], v]]),
      );
      if (!Object.keys(changes).length) return;
      if (changes.expected_on && b.expectedOn! < todayCN()) throw badRequest('预计到货日已经过了，请重新选择');
      await update(trx, o, next);
      await log(trx, req, o, 'update_delivery', null, { changes });
    });
    return { ok: true };
  });

  // ---------- 看单据 ----------

  app.get('/', async (req) => {
    const auth = requireUser(req);
    const { q, limit, offset } = pageQuery(req);
    const query = req.query as { scope?: string; status?: string; project?: string };
    const projectId = Number(query.project) || 0;
    const statuses = String(query.status ?? '')
      .split(',')
      .filter((s): s is OrderStatus => s in ORDER_STATUS_LABELS);
    const all = query.scope === 'all';
    const seeAll = canViewAll(auth);
    const keeper = hasRole(auth, 'warehouse');
    if (all && !seeAll && !keeper && !hasRole(auth, 'pm')) throw forbidden();
    const words = cleanText(q)
      .split(' ')
      .filter(Boolean)
      .slice(0, 5)
      .map((w) => ({ raw: `%${w.replace(/[\\%_]/g, (c) => '\\' + c)}%`, key: `%${materialKey(w).replace(/[\\%_]/g, (c) => '\\' + c)}%` }));
    const base = db
      .selectFrom('purchase_orders as o')
      .leftJoin('projects as p', 'p.id', 'o.project_id')
      .leftJoin('suppliers as s', 's.id', 'o.supplier_id')
      .innerJoin('users as u', 'u.id', 'o.created_by')
      .where('o.deleted_at', 'is', null)
      .where((eb) =>
        eb.and([
          ...(all
            ? [
                seeAll
                  ? eb('o.status', '!=', 'draft')
                  : eb.or([
                      ...(keeper ? [eb('o.status', 'in', WAREHOUSE_STATUSES)] : []),
                      ...(auth.managed.length ? [eb.and([eb('o.status', '!=', 'draft'), eb('o.project_id', 'in', auth.managed)])] : []),
                    ]),
              ]
            : [eb.or([eb('o.created_by', '=', auth.userId), eb.and([eb('o.submitted_by', '=', auth.userId), eb('o.status', '!=', 'draft')])])]),
          ...(statuses.length ? [eb('o.status', 'in', statuses)] : []),
          ...(projectId ? [eb('o.project_id', '=', projectId)] : []),
          ...words.map((w) =>
            eb.or([
              eb('o.order_no', 'like', w.raw),
              eb('o.summary', 'like', w.raw),
              eb('p.name', 'like', w.raw),
              eb('u.name', 'like', w.raw),
              eb('s.search_text', 'like', w.key),
            ]),
          ),
        ]),
      );
    const total = await base.select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow();
    const rows = await base
      .select(['o.id', 'o.order_no', 'o.status', 'o.summary', 'o.total', 'o.urgent', 'o.submitted_at', 'o.updated_at', 'o.created_by', 'o.submitted_by', 'o.project_id', 'o.expected_on'])
      .select([isAwaiting.as('awaiting'), hasOpenException.as('exception')])
      .select(['p.name as project', 's.name as supplier', 'u.name as creator'])
      .orderBy(sql`coalesce(o.submitted_at, o.created_at)`, 'desc')
      .orderBy('o.id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute();
    return {
      total: Number(total.n),
      canAll: seeAll || keeper || hasRole(auth, 'pm'),
      items: rows.map((o) => ({
        id: o.id,
        orderNo: o.order_no,
        status: o.status,
        statusLabel: ORDER_STATUS_LABELS[o.status],
        summary: o.summary,
        project: o.project,
        supplier: o.supplier,
        creator: o.creator,
        total: yuan(o.total),
        urgent: !!o.urgent,
        time: o.submitted_at ?? o.updated_at,
        overdueDays: overdueDays(o, !!o.awaiting),
        exception: !!o.exception,
        canEdit: permissions(auth, o).edit,
      })),
    };
  });

  /** 单据详情。微信链接里只有单号，所以编号和单号都能查。 */
  app.get('/:id', async (req) => {
    const auth = requireUser(req);
    const key = (req.params as { id: string }).id;
    const byNo = /^CG\d{8}-\d{2,6}$/.test(key);
    const o = await db
      .selectFrom('purchase_orders')
      .selectAll()
      .where(byNo ? 'order_no' : 'id', '=', byNo ? key : idParam(req))
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!o || !canView(auth, o)) throw notFound('找不到这张单，或者你没有权限看');
    const can = permissions(auth, o);
    // 草稿里的内容还没变成正式明细（包括没提交就作废的）
    const editing = o.draft !== null;
    const r = await resolveContent(db, await contentOf(db, o));
    const saved = editing ? [] : await itemsOf(db, o.id, o.version);
    // 已批准的显示批准当时的对比；还在填的、待审批的显示现在的
    const live = editing || o.status === 'pending' ? await compareMap(db, editing ? r.materials.map((m) => m.id) : saved.map((i) => i.material_id)) : null;
    // 还没付款的，让填单的人和总经理看到仓库还有多少
    const stock = editing || ['pending', 'to_pay'].includes(o.status) ? await stockOf(db, editing ? r.materials.map((m) => m.id) : saved.map((i) => i.material_id)) : null;
    // 待审批的：和项目的用料清单比一下，买多了标出来
    const usage = o.status === 'pending' && o.project_id ? await listUsage(db, o.project_id) : null;
    const items = editing
      ? r.content.items.map((i, n) => {
          const m = r.materials[n]!;
          const line = draftTotals(r).lines[n]!;
          return {
            materialId: m.id,
            name: m.name,
            spec: m.spec,
            priceUnit: m.priceUnit,
            stockUnit: m.stockUnit,
            unitsPerStock: m.unitsPerStock,
            unitPrice: i.unitPrice,
            quantity: i.quantity,
            amount: line.amount === null ? null : yuan(line.amount),
            compare: live!.get(m.id) ?? null,
            stock: stock!(m.id),
            list: null,
          };
        })
      : saved.map((i) => ({
          materialId: i.material_id,
          name: i.name,
          spec: i.spec,
          priceUnit: i.price_unit,
          stockUnit: i.stock_unit,
          unitsPerStock: trimDecimal(i.units_per_stock),
          unitPrice: trimDecimal(i.unit_price, 2),
          quantity: trimDecimal(i.quantity),
          amount: yuan(i.amount),
          compare: live
            ? (live.get(i.material_id) ?? null)
            : i.last_price && i.last_date
              ? { last: trimDecimal(i.last_price, 2), lastDate: i.last_date, lastSupplier: i.last_supplier ?? '' }
              : null,
          stock: stock ? stock(i.material_id) : null,
          list: usage && purchaseNote(usage, i),
        }));
    const people = new Map(
      (
        await db
          .selectFrom('users')
          .select(['id', 'name'])
          .where('id', 'in', [o.created_by, o.submitted_by ?? 0, o.approved_by ?? 0, o.voided_by ?? 0])
          .execute()
      ).map((u) => [u.id, u.name]),
    );
    const [payment, receiving, files, logs] = await Promise.all([
      paymentOf(db, auth, box, o),
      receivingOf(db, auth, o),
      db
        .selectFrom('attachments')
        .select(['id', 'file_name', 'mime', 'size'])
        .where('owner_type', '=', ORDER_FILE)
        .where('owner_id', '=', o.id)
        .where('voided_at', 'is', null)
        .orderBy('id')
        .execute(),
      db
        .selectFrom('operation_logs as l')
        .leftJoin('users as u', 'u.id', 'l.operator_id')
        .select(['l.id', 'l.action', 'l.detail', 'l.created_at', 'u.name'])
        .where('l.target_type', '=', 'order')
        .where('l.target_id', '=', String(o.id))
        .orderBy('l.id', 'desc')
        .execute(),
    ]);
    const usable = (v: string) => toScaled(v, 6);
    return {
      order: {
        id: o.id,
        orderNo: o.order_no,
        status: o.status,
        statusLabel: ORDER_STATUS_LABELS[o.status],
        rev: o.rev,
        version: o.version,
        project: r.project,
        supplier: r.supplier && { ...r.supplier, statusLabel: SUPPLIER_STATUS_LABELS[r.supplier.status] },
        freight: yuan(o.freight),
        discount: yuan(o.discount),
        total: yuan(o.total),
        urgent: !!o.urgent,
        urgentReason: o.urgent_reason,
        expectedOn: o.expected_on,
        deliveryType: o.delivery_type,
        address: o.address,
        receiver: o.receiver,
        remark: o.remark,
        creator: people.get(o.created_by)!,
        submitter: o.submitted_by ? people.get(o.submitted_by)! : null,
        submittedAt: o.submitted_at,
        approver: o.approved_by ? people.get(o.approved_by)! : null,
        approvedAt: o.approved_at,
        rejectReason: o.status === 'rejected' ? o.reject_reason : null,
        voidReason: o.void_reason,
        voidedBy: o.voided_by ? people.get(o.voided_by)! : null,
        voidedAt: o.voided_at,
      },
      items: items.map((i) => ({
        ...i,
        unitKey: unitKeyOf(i),
        change: i.compare && usable(i.unitPrice) ? change(i.unitPrice, i.compare.last) : null,
      })),
      flags: flagsOf(o, r.supplier?.status, items),
      content: can.edit ? { ...r.content, items: r.content.items.map((i, n) => ({ ...i, unitKey: unitKeyOf(r.materials[n]!) })) } : null,
      /** 合同上印着收款账号，仓管和项目经理是空的 */
      files: canSeePapers(auth, o) ? files.map((f) => ({ id: f.id, name: f.file_name, mime: f.mime, size: f.size })) : null,
      filesEnabled: storage !== null,
      payment,
      receiving,
      logs: logs.map((l) => ({ id: l.id, action: l.action, label: ACTION_LABELS[l.action] ?? l.action, by: l.name, at: l.created_at, detail: l.detail })),
      can: receiving
        ? {
            ...can,
            voidPayment: can.voidPayment && !receiving.exceptions.length,
            receive: can.receive && receiving.items.some((i) => i.awaiting !== '0'),
            rate: can.rate && !receiving.rating,
          }
        : can,
    };
  });

  // ---------- 合同、报价单 ----------

  async function orderForFiles(auth: AuthInfo, id: number) {
    const o = await db.selectFrom('purchase_orders').selectAll().where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst();
    if (!o || !canView(auth, o)) throw notFound('找不到这张单');
    if (!permissions(auth, o).files) throw forbidden();
    return o;
  }

  app.post('/:id/files/:fid/void', async (req) => {
    const auth = requireUser(req);
    const o = await orderForFiles(auth, idParam(req));
    const fid = idParam(req, 'fid');
    await db.transaction().execute(async (trx) => {
      const r = await trx
        .updateTable('attachments')
        .set({ voided_by: auth.userId, voided_at: new Date() })
        .where('id', '=', fid)
        .where('owner_type', '=', ORDER_FILE)
        .where('owner_id', '=', o.id)
        .where('voided_at', 'is', null)
        .executeTakeFirst();
      if (!Number(r.numUpdatedRows)) throw notFound('找不到这个附件');
      await log(trx, req, o, 'void_file', null, { attachmentId: fid });
    });
    return { ok: true };
  });

  await app.register(async (sub) => {
    // 先核对权限再接收文件
    sub.addHook('onRequest', async (req) => {
      storageOrFail(storage);
      await orderForFiles(requireUser(req), idParam(req));
    });
    sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE }, (_req, body, done) => done(null, body));
    sub.post('/:id/files', { bodyLimit: MAX_FILE }, async (req) => {
      const auth = requireUser(req);
      const id = idParam(req);
      const fileId = await saveAttachment(db, storage, req, { type: ORDER_FILE, id, userId: auth.userId });
      await writeLog(db, { targetType: 'order', targetId: id, action: 'add_file', operatorId: auth.userId, detail: { attachmentId: fileId }, ip: req.ip });
      return { id: fileId };
    });
  });
}

/** 首页"我的待办"里和采购单有关的几项 */
export async function orderTodos(db: DB, auth: AuthInfo) {
  const items: Array<{ key: string; title: string; detail?: string | null; link: string; level: 'normal' | 'warn' }> = [];
  const pick = () =>
    db
      .selectFrom('purchase_orders as o')
      .leftJoin('projects as p', 'p.id', 'o.project_id')
      .select(['o.id', 'o.order_no', 'o.summary', 'o.urgent', 'o.status', 'o.reject_reason', 'p.name as project'])
      .where('o.deleted_at', 'is', null);
  if (hasRole(auth, 'gm')) {
    const r = await db
      .selectFrom('purchase_orders')
      .select([sql<number>`count(*)`.as('n'), sql<number>`coalesce(sum(urgent), 0)`.as('urgent')])
      .where('status', '=', 'pending')
      .executeTakeFirstOrThrow();
    if (Number(r.n)) {
      const u = Number(r.urgent);
      items.push({ key: 'pending_orders', title: `${r.n} 张单等你审批`, detail: u ? `其中 ${u} 张加急` : null, link: '/approvals', level: u ? 'warn' : 'normal' });
    }
  }
  if (hasRole(auth, 'finance')) {
    const r = await db
      .selectFrom('purchase_orders')
      .select([sql<number>`count(*)`.as('n'), sql<number>`coalesce(sum(urgent), 0)`.as('urgent')])
      .where('status', '=', 'to_pay')
      .executeTakeFirstOrThrow();
    if (Number(r.n)) {
      const u = Number(r.urgent);
      items.push({ key: 'to_pay_orders', title: `${r.n} 张单待付款`, detail: u ? `其中 ${u} 张加急` : null, link: '/orders?scope=all&status=to_pay', level: u ? 'warn' : 'normal' });
    }
  }
  if (hasRole(auth, 'buyer')) {
    for (const o of await pick().where('o.status', '=', 'to_fill').orderBy('o.urgent', 'desc').orderBy('o.id').limit(20).execute()) {
      items.push({
        key: `fill_${o.id}`,
        title: `${o.urgent ? '加急｜' : ''}待补充：${o.summary}`,
        detail: `${o.project ?? ''} · ${o.order_no}`,
        link: `/orders/${o.id}/edit`,
        level: o.urgent ? 'warn' : 'normal',
      });
    }
  }
  const today = todayCN();
  // 到货超期推给采购员和总经理（B10），同样的事也在待办里
  if (hasRole(auth, 'buyer', 'gm')) {
    const late = await db
      .selectFrom('purchase_orders as o')
      .select(sql<number>`count(*)`.as('n'))
      .where('o.status', 'in', UNRECEIVED)
      .where('o.expected_on', '<', today)
      .where(isAwaiting)
      .executeTakeFirstOrThrow();
    if (Number(late.n)) items.push({ key: 'overdue_orders', title: `${late.n} 张单到货超期`, detail: '过了预计到货日还没到齐，请催供应商', link: '/unreceived', level: 'warn' });
  }
  const receive = await db
    .selectFrom('purchase_orders as o')
    .select([sql<number>`count(*)`.as('n'), sql<number>`coalesce(sum(o.expected_on <= ${today}), 0)`.as('due')])
    .where('o.status', 'in', UNRECEIVED)
    .where(isAwaiting)
    .$if(!hasRole(auth, 'warehouse'), (q) => q.where('o.created_by', '=', auth.userId))
    .executeTakeFirstOrThrow();
  if (Number(receive.n)) {
    const due = Number(receive.due);
    items.push({ key: 'receive_orders', title: `${receive.n} 张单等到货验收`, detail: due ? `其中 ${due} 张今天该到或已经超期` : '货到了点进去验收', link: '/receive', level: due ? 'warn' : 'normal' });
  }
  const exceptions = db
    .selectFrom('order_exceptions as x')
    .innerJoin('purchase_orders as o', 'o.id', 'x.order_id')
    .innerJoin('purchase_order_items as i', 'i.id', 'x.order_item_id')
    .select(['x.id', 'x.type', 'x.quantity', 'o.order_no', 'i.name', 'i.stock_unit'])
    .where('x.closed_at', 'is', null)
    .where('x.voided_at', 'is', null)
    .orderBy('x.id')
    .limit(20);
  const undecided = await exceptions
    .where('x.method', 'is', null)
    .$if(!hasRole(auth, 'buyer'), (q) => q.where('o.created_by', '=', auth.userId))
    .execute();
  for (const x of undecided) {
    items.push({ key: `exception_${x.id}`, title: `${EXCEPTION_LABELS[x.type]}：${x.name} ${qtyText(qty(x.quantity))} ${x.stock_unit}`, detail: `要选补货、换货或退款 · ${x.order_no}`, link: `/o/${x.order_no}`, level: 'warn' });
  }
  if (hasRole(auth, 'finance')) {
    const due = await db
      .selectFrom('order_exceptions as x')
      .innerJoin('purchase_orders as o', 'o.id', 'x.order_id')
      .select(['o.order_no', 'o.summary'])
      .where('x.method', '=', 'refund')
      .where('x.closed_at', 'is', null)
      .where('x.voided_at', 'is', null)
      .groupBy(['o.id', 'o.order_no', 'o.summary'])
      .orderBy('o.id')
      .limit(20)
      .execute();
    for (const o of due) items.push({ key: `refund_${o.order_no}`, title: `等退款到账：${o.summary}`, detail: `到账后登记金额、日期和凭证 · ${o.order_no}`, link: `/o/${o.order_no}`, level: 'normal' });
  }
  const finishing = await pick()
    .where('o.created_by', '=', auth.userId)
    .where((eb: ExpressionBuilder<any, any>) =>
      eb.or([eb('o.status', '=', 'to_invoice'), eb.and([eb('o.status', '=', 'done'), sql<boolean>`not exists (select 1 from supplier_ratings r where r.order_id = o.id)`])]),
    )
    .orderBy('o.status')
    .orderBy('o.id')
    .limit(20)
    .execute();
  for (const o of finishing) {
    const invoice = o.status === 'to_invoice';
    items.push({ key: `${invoice ? 'invoice' : 'rate'}_${o.id}`, title: `${invoice ? '待传发票' : '给供应商评分'}：${o.summary}`, detail: `${o.project ?? ''} · ${o.order_no}`, link: `/o/${o.order_no}`, level: 'normal' });
  }
  const mine = await pick()
    .where('o.status', 'in', ['rejected', 'revising'])
    .where((eb: ExpressionBuilder<any, any>) => eb.or([eb('o.created_by', '=', auth.userId), eb('o.submitted_by', '=', auth.userId)]))
    .orderBy('o.id', 'desc')
    .limit(20)
    .execute();
  for (const o of mine) {
    const rejected = o.status === 'rejected';
    items.push({
      key: `mine_${o.id}`,
      title: `${rejected ? '被驳回' : '修改中，还没重新提交'}：${o.summary}`,
      detail: rejected ? `原因：${o.reject_reason}` : `${o.project ?? ''} · ${o.order_no}`,
      link: `/o/${o.order_no}`,
      level: rejected ? 'warn' : 'normal',
    });
  }
  return items;
}
