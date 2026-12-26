import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import { hasRole, owns, requireUser } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import type { DB } from '../db/index.js';
import type { Database, ExpensePaymentKind, ExpenseStatus, ExpensesTable } from '../db/schema.js';
import { MAX_FILE, saveAttachment, storageOrFail } from '../files/attachments.js';
import type { FileStorage } from '../files/storage.js';
import { todayCN } from '../lib/dates.js';
import { toScaled } from '../lib/decimal.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam, pageQuery } from '../lib/params.js';
import { cleanText, isDuplicate } from '../lib/text.js';
import { parse } from '../lib/validate.js';
import { notifyExpense } from '../notify/messages.js';
import { nextDocNo, yuan } from '../orders/service.js';
import { canViewAllExpenses, canViewExpense, EXPENSE_FILE, EXPENSE_LABELS, EXPENSE_RECEIPT, expenseCan, statusLabel } from './service.js';

type Expense = Selectable<ExpensesTable>;
type Trx = Transaction<Database>;
type Can = ReturnType<typeof expenseCan>;

/** 单笔最多 100 万，多打几个 0 时能拦住 */
const MAX_FEN = 100_000_000n;
const need = (label: string, max: number) =>
  z
    .string(`请填写${label}`)
    .transform(cleanText)
    .pipe(z.string().min(1, `请填写${label}`).max(max, `${label}最多 ${max} 个字`));
const contentSchema = z.object({
  type: z.enum(['advance', 'reimburse', 'entertain'], '请选择申请哪一种'),
  projectId: z.number().int().positive().max(4294967295).nullable(),
  reason: need('事由', 500),
  occurredOn: z.iso.date('请选择日期').nullable(),
  amount: z.string('请填写金额').max(30, '金额不对'),
});
const createSchema = contentSchema.extend({ clientKey: z.string('请刷新页面后重试').regex(/^[\w-]{8,40}$/, '请刷新页面后重试') });
const version = z.number('请刷新页面后重试').int().positive();
const reasonSchema = z.object({ version, reason: need('原因', 200) });

function money(v: string, label: string, zero = false): number {
  const fen = toScaled(v, 2);
  if (fen === null) throw badRequest(`${label}不对，请填数字，最多两位小数`);
  if (fen === 0n && !zero) throw badRequest(`${label}要大于 0`);
  if (fen > MAX_FEN) throw badRequest(`${label}最多 100 万元，请检查是不是多打了 0`);
  return Number(fen);
}

const ACTION_LABELS: Record<string, string> = {
  submit: '提交申请',
  edit: '修改后重新提交',
  approve: '批准申请',
  reject: '驳回申请',
  settle: '提交报销',
  approve_settle: '批准报销',
  reject_settle: '驳回报销',
  pay: '登记付款',
  topup: '登记补付',
  refund: '登记收回多余的钱',
  void_payment: '作废付款登记',
  void: '作废',
  add_file: '上传票据',
  void_file: '作废票据',
  add_receipt: '上传回单',
  void_receipt: '作废回单',
};
const KIND_LABELS: Record<ExpensePaymentKind, string> = { pay: '付款', topup: '补付差额', refund: '退回多余的钱' };

/** 列表上的筛选；待审批、待付款都包括报销那一轮 */
const FILTERS: Record<string, ExpenseStatus[]> = { pending: ['pending', 'settling'], to_pay: ['to_pay', 'to_balance'], to_settle: ['to_settle'] };

export async function expenseRoutes(app: FastifyInstance, opts: { db: DB; storage: FileStorage | null }) {
  const { db, storage } = opts;
  const tx = <T>(fn: (trx: Trx) => Promise<T>) => db.transaction().setIsolationLevel('read committed').execute(fn);

  /** 锁住再改。没有权限做的给 403，状态变了的给 409。 */
  async function lock(trx: Trx, req: FastifyRequest, what: keyof Can, v?: number): Promise<{ e: Expense; auth: AuthInfo }> {
    const auth = requireUser(req);
    const e = await trx.selectFrom('expenses').selectAll().where('id', '=', idParam(req)).forUpdate().executeTakeFirst();
    if (!e || !canViewExpense(auth, e)) throw notFound('找不到这张单');
    if (!expenseCan(auth, e)[what]) {
      const role = { approve: hasRole(auth, 'gm'), pay: hasRole(auth, 'finance'), voidPayment: hasRole(auth, 'finance'), receipts: hasRole(auth, 'finance'), void: e.created_by === auth.userId || hasRole(auth, 'gm') };
      if (!(what in role ? role[what as keyof typeof role] : what === 'edit' ? e.created_by === auth.userId : owns(auth, e.created_by))) throw forbidden();
      throw conflict(`这张单现在是"${statusLabel(e)}"，不能这样操作，请刷新后再看`);
    }
    if (v !== undefined && v !== e.version) throw conflict('这张单刚刚改过，请刷新后再看');
    return { e, auth };
  }
  async function change(trx: Trx, req: FastifyRequest, e: Expense, action: string, status: ExpenseStatus, set: Partial<Expense> = {}, detail: Record<string, unknown> | null = null) {
    await trx
      .updateTable('expenses')
      .set({ ...set, status, version: e.version + 1 } as object)
      .where('id', '=', e.id)
      .execute();
    await writeLog(trx, { targetType: 'expense', targetId: e.id, action, operatorId: req.auth!.userId, fromStatus: e.status, toStatus: status, detail, ip: req.ip });
  }

  /** 检查填的内容。before 是修改前的，日期没动就不再检查（驳回后再交时，请客的日子可能已经过了） */
  async function checked(trx: Trx, b: z.infer<typeof contentSchema>, before?: Expense) {
    const amount = money(b.amount, '金额');
    const today = todayCN();
    if (b.type !== 'advance' && !b.occurredOn) throw badRequest(b.type === 'entertain' ? '请选择哪天应酬' : '请选择哪天花的钱');
    if (b.type === 'reimburse' && b.occurredOn! > today) throw badRequest('垫付是已经花了的钱，日期不能晚于今天。还没花的请选"预支"');
    const same = before?.type === b.type && before.occurred_on === b.occurredOn;
    if (b.type === 'entertain' && b.occurredOn! < today && !same) throw badRequest('应酬要提前报备，日期不能早于今天。已经花了的请选"垫付"');
    if (b.projectId && b.projectId !== before?.project_id) {
      const p = await trx.selectFrom('projects').select(['name', 'status', 'is_stock']).where('id', '=', b.projectId).executeTakeFirst();
      if (!p || p.is_stock) throw badRequest('找不到这个项目，请重新选择');
      if (p.status !== 'active') throw badRequest(`项目"${p.name}"已经结束，请重新选择`);
    }
    return { type: b.type, project_id: b.projectId, reason: b.reason, occurred_on: b.type === 'advance' ? null : b.occurredOn, amount };
  }

  app.get('/', async (req) => {
    const auth = requireUser(req);
    const { q, limit, offset } = pageQuery(req);
    const { scope, status } = req.query as { scope?: string; status?: string };
    const all = scope === 'all';
    if (all && !canViewAllExpenses(auth)) throw forbidden();
    const words = cleanText(q)
      .split(' ')
      .filter(Boolean)
      .slice(0, 5)
      .map((w) => `%${w.replace(/[\\%_]/g, '\\$&')}%`);
    const filter = FILTERS[status ?? ''];
    const base = db
      .selectFrom('expenses as e')
      .innerJoin('users as u', 'u.id', 'e.created_by')
      .leftJoin('projects as p', 'p.id', 'e.project_id')
      .where((eb) =>
        eb.and([
          ...(all ? [] : [eb('e.created_by', '=', auth.userId)]),
          ...(filter ? [eb('e.status', 'in', filter)] : []),
          ...words.map((w) => eb.or([eb('e.doc_no', 'like', w), eb('e.reason', 'like', w), eb('u.name', 'like', w), eb('p.name', 'like', w)])),
        ]),
      );
    const total = await base.select(sql<number>`count(*)`.as('n')).executeTakeFirstOrThrow();
    const rows = await base.selectAll('e').select(['u.name as creator', 'p.name as project']).orderBy('e.id', 'desc').limit(limit).offset(offset).execute();
    return {
      total: Number(total.n),
      items: rows.map((e) => ({
        id: e.id,
        docNo: e.doc_no,
        type: e.type,
        typeLabel: EXPENSE_LABELS[e.type],
        status: e.status,
        statusLabel: statusLabel(e),
        reason: e.reason,
        project: e.project,
        amount: yuan(e.actual_amount ?? e.amount),
        creator: e.creator,
        submittedAt: e.submitted_at,
      })),
    };
  });

  app.post('/', async (req) => {
    const auth = requireUser(req);
    const b = parse(createSchema, req.body);
    const existing = () => db.selectFrom('expenses').select('id').where('created_by', '=', auth.userId).where('client_key', '=', b.clientKey).executeTakeFirst();
    const before = await existing();
    if (before) return { id: before.id };
    try {
      return await tx(async (trx) => {
        const c = await checked(trx, b);
        const r = await trx
          .insertInto('expenses')
          .values({ ...c, doc_no: await nextDocNo(trx, 'FY'), client_key: b.clientKey, created_by: auth.userId })
          .executeTakeFirstOrThrow();
        const id = Number(r.insertId);
        await writeLog(trx, { targetType: 'expense', targetId: id, action: 'submit', operatorId: auth.userId, toStatus: 'pending', detail: { amount: yuan(c.amount) }, ip: req.ip });
        await notifyExpense(trx, id, 'pending');
        return { id };
      });
    } catch (err) {
      const same = isDuplicate(err) ? await existing() : undefined;
      if (same) return { id: same.id };
      throw err;
    }
  });

  app.put('/:id', async (req) => {
    const b = parse(contentSchema.extend({ version }), req.body);
    await tx(async (trx) => {
      const { e } = await lock(trx, req, 'edit', b.version);
      const c = await checked(trx, b, e);
      await change(trx, req, e, 'edit', 'pending', { ...c, submitted_at: new Date(), reject_reason: null }, { before: { type: e.type, reason: e.reason, amount: yuan(e.amount), occurredOn: e.occurred_on }, amount: yuan(c.amount) });
      await notifyExpense(trx, e.id, 'pending');
    });
    return { ok: true };
  });

  app.get('/:id', async (req) => {
    const auth = requireUser(req);
    const e = await db.selectFrom('expenses').selectAll().where('id', '=', idParam(req)).executeTakeFirst();
    if (!e || !canViewExpense(auth, e)) throw notFound('找不到这张单，或者你没有权限看');
    const [project, users, payments, files, logs] = await Promise.all([
      e.project_id ? db.selectFrom('projects').select(['id', 'name']).where('id', '=', e.project_id).executeTakeFirst() : undefined,
      db
        .selectFrom('users')
        .select(['id', 'name'])
        .where('id', 'in', [e.created_by, e.approved_by ?? 0, e.settle_approved_by ?? 0, e.voided_by ?? 0])
        .execute(),
      db.selectFrom('expense_payments as p').innerJoin('users as u', 'u.id', 'p.created_by').selectAll('p').select('u.name as by').where('p.expense_id', '=', e.id).orderBy('p.id').execute(),
      db.selectFrom('attachments').select(['id', 'owner_type', 'file_name', 'mime', 'size']).where('owner_type', 'in', [EXPENSE_FILE, EXPENSE_RECEIPT]).where('owner_id', '=', e.id).where('voided_at', 'is', null).orderBy('id').execute(),
      db
        .selectFrom('operation_logs as l')
        .leftJoin('users as u', 'u.id', 'l.operator_id')
        .select(['l.id', 'l.action', 'l.detail', 'l.created_at', 'u.name'])
        .where('l.target_type', '=', 'expense')
        .where('l.target_id', '=', String(e.id))
        .orderBy('l.id', 'desc')
        .execute(),
    ]);
    const name = (id: number | null) => users.find((u) => u.id === id)?.name ?? null;
    const filesOf = (t: string) => files.filter((f) => f.owner_type === t).map((f) => ({ id: f.id, name: f.file_name, mime: f.mime, size: f.size }));
    const diff = e.actual_amount === null ? null : e.actual_amount - e.amount;
    const can = expenseCan(auth, e);
    return {
      id: e.id,
      docNo: e.doc_no,
      type: e.type,
      typeLabel: EXPENSE_LABELS[e.type],
      status: e.status,
      statusLabel: statusLabel(e),
      version: e.version,
      project: project ?? null,
      reason: e.reason,
      occurredOn: e.occurred_on,
      amount: yuan(e.amount),
      actualAmount: e.actual_amount === null ? null : yuan(e.actual_amount),
      settleNote: e.settle_note,
      /** 多退少补：refund 员工退回，topup 公司补付 */
      balance: diff ? { kind: diff < 0 ? 'refund' : 'topup', amount: yuan(Math.abs(diff)) } : null,
      /** 要登记的这一笔是多少 */
      due: e.status === 'to_pay' ? yuan(e.amount) : e.status === 'to_balance' ? yuan(Math.abs(diff!)) : null,
      creator: name(e.created_by)!,
      submittedAt: e.submitted_at,
      approver: name(e.approved_by),
      approvedAt: e.approved_at,
      settleApprover: name(e.settle_approved_by),
      settleApprovedAt: e.settle_approved_at,
      rejectReason: e.status === 'rejected' || e.status === 'to_settle' ? e.reject_reason : null,
      voidReason: e.void_reason,
      voidedBy: name(e.voided_by),
      voidedAt: e.voided_at,
      payments: payments.map((p) => ({ id: p.id, kind: p.kind, kindLabel: KIND_LABELS[p.kind], amount: yuan(p.amount), paidOn: p.paid_on, by: p.by, voided: p.voided_at !== null, voidReason: p.void_reason })),
      files: filesOf(EXPENSE_FILE),
      receipts: filesOf(EXPENSE_RECEIPT),
      filesEnabled: storage !== null,
      today: todayCN(),
      logs: logs.map((l) => ({ id: l.id, label: ACTION_LABELS[l.action] ?? l.action, by: l.name, at: l.created_at, reason: (l.detail as { reason?: string } | null)?.reason ?? null })),
      can,
    };
  });

  app.post('/:id/approve', async (req) => {
    const b = parse(z.object({ version }), req.body);
    await tx(async (trx) => {
      const { e, auth } = await lock(trx, req, 'approve', b.version);
      const now = new Date();
      if (e.status === 'pending') {
        await change(trx, req, e, 'approve', 'to_pay', { approved_by: auth.userId, approved_at: now }, { amount: yuan(e.amount) });
        await notifyExpense(trx, e.id, 'to_pay');
      } else {
        const even = e.actual_amount === e.amount;
        await change(trx, req, e, 'approve_settle', even ? 'done' : 'to_balance', { settle_approved_by: auth.userId, settle_approved_at: now }, { amount: yuan(e.actual_amount!) });
        if (!even) await notifyExpense(trx, e.id, 'to_pay');
      }
      await notifyExpense(trx, e.id, 'approved');
    });
    return { ok: true };
  });

  app.post('/:id/reject', async (req) => {
    const b = parse(reasonSchema, req.body);
    await tx(async (trx) => {
      const { e } = await lock(trx, req, 'approve', b.version);
      const settling = e.status === 'settling';
      await change(trx, req, e, settling ? 'reject_settle' : 'reject', settling ? 'to_settle' : 'rejected', { reject_reason: b.reason }, { reason: b.reason });
      await notifyExpense(trx, e.id, 'rejected');
    });
    return { ok: true };
  });

  /** 预支、应酬花完以后报实际金额。一分没花填 0，钱全部退回。 */
  app.post('/:id/settle', async (req) => {
    const b = parse(z.object({ version, amount: z.string('请填写实际花了多少').max(30, '金额不对'), note: z.string().transform(cleanText).pipe(z.string().max(500, '说明最多 500 个字')).default('') }), req.body);
    await tx(async (trx) => {
      const { e } = await lock(trx, req, 'settle', b.version);
      const actual = money(b.amount, '实际花费', true);
      await change(trx, req, e, 'settle', 'settling', { actual_amount: actual, settle_note: b.note || null, submitted_at: new Date(), reject_reason: null }, { amount: yuan(actual) });
      await notifyExpense(trx, e.id, 'pending');
    });
    return { ok: true };
  });

  /** 登记付款、补付或收回。金额由系统算，页面传来的一律不看。 */
  app.post('/:id/pay', async (req) => {
    const b = parse(z.object({ version, paidOn: z.iso.date('请选择日期') }), req.body);
    if (b.paidOn > todayCN()) throw badRequest('日期不能晚于今天。请在付完款以后再登记');
    await tx(async (trx) => {
      const { e, auth } = await lock(trx, req, 'pay', b.version);
      const diff = e.status === 'to_balance' ? e.actual_amount! - e.amount : 0;
      const kind: ExpensePaymentKind = e.status === 'to_pay' ? 'pay' : diff > 0 ? 'topup' : 'refund';
      const amount = kind === 'pay' ? e.amount : Math.abs(diff);
      await trx.insertInto('expense_payments').values({ expense_id: e.id, kind, amount, paid_on: b.paidOn, created_by: auth.userId }).execute();
      await change(trx, req, e, kind, kind === 'pay' && e.type !== 'reimburse' ? 'to_settle' : 'done', { reject_reason: null }, { amount: yuan(amount), paidOn: b.paidOn });
    });
    return { ok: true };
  });

  app.post('/:id/payment/void', async (req) => {
    const b = parse(reasonSchema, req.body);
    await tx(async (trx) => {
      const { e, auth } = await lock(trx, req, 'voidPayment', b.version);
      const last = await trx.selectFrom('expense_payments').selectAll().where('expense_id', '=', e.id).where('voided_at', 'is', null).orderBy('id', 'desc').limit(1).executeTakeFirst();
      // 报销正好花完、没有补退的，最后一笔是最早那次付款，已经核销过了
      if (!last || (last.kind === 'pay' && e.type !== 'reimburse' && e.status === 'done')) throw badRequest('报销已经批准了，这笔付款不能作废');
      await trx.updateTable('expense_payments').set({ voided_by: auth.userId, voided_at: new Date(), void_reason: b.reason }).where('id', '=', last.id).execute();
      await change(trx, req, e, 'void_payment', last.kind === 'pay' ? 'to_pay' : 'to_balance', {}, { reason: b.reason, paymentId: last.id });
    });
    return { ok: true };
  });

  app.post('/:id/void', async (req) => {
    const b = parse(reasonSchema, req.body);
    await tx(async (trx) => {
      const { e, auth } = await lock(trx, req, 'void', b.version);
      await change(trx, req, e, 'void', 'voided', { voided_by: auth.userId, voided_at: new Date(), void_reason: b.reason }, { reason: b.reason });
    });
    return { ok: true };
  });

  // ---------- 票据和回单 ----------

  for (const [path, type, what, add, remove] of [
    ['files', EXPENSE_FILE, 'files', 'add_file', 'void_file'],
    ['receipts', EXPENSE_RECEIPT, 'receipts', 'add_receipt', 'void_receipt'],
  ] as const) {
    app.post(`/:id/${path}/:fid/void`, async (req) => {
      const fid = idParam(req, 'fid');
      await tx(async (trx) => {
        const { e, auth } = await lock(trx, req, what);
        const r = await trx
          .updateTable('attachments')
          .set({ voided_by: auth.userId, voided_at: new Date() })
          .where('id', '=', fid)
          .where('owner_type', '=', type)
          .where('owner_id', '=', e.id)
          .where('voided_at', 'is', null)
          .executeTakeFirst();
        if (!Number(r.numUpdatedRows)) throw notFound('找不到这个附件');
        await writeLog(trx, { targetType: 'expense', targetId: e.id, action: remove, operatorId: auth.userId, detail: { attachmentId: fid }, ip: req.ip });
      });
      return { ok: true };
    });
    await app.register(async (sub) => {
      // 先核对权限再接收文件
      sub.addHook('onRequest', async (req) => {
        requireUser(req);
        storageOrFail(storage);
        await tx((trx) => lock(trx, req, what));
      });
      sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE }, (_req, body, done) => done(null, body));
      sub.post(`/:id/${path}`, { bodyLimit: MAX_FILE }, async (req) => {
        const auth = requireUser(req);
        const id = idParam(req);
        const fileId = await saveAttachment(db, storage, req, { type, id, userId: auth.userId });
        await writeLog(db, { targetType: 'expense', targetId: id, action: add, operatorId: auth.userId, detail: { attachmentId: fileId }, ip: req.ip });
        return { id: fileId };
      });
    });
  }
}

/** 首页"我的待办"里和费用有关的 */
export async function expenseTodos(db: DB, auth: AuthInfo) {
  const items: Array<{ key: string; title: string; detail?: string | null; link: string; level: 'normal' | 'warn' }> = [];
  const count = async (list: ExpenseStatus[]) => Number((await db.selectFrom('expenses').select(sql<number>`count(*)`.as('n')).where('status', 'in', list).executeTakeFirstOrThrow()).n);
  if (hasRole(auth, 'gm')) {
    const n = await count(FILTERS.pending!);
    if (n) items.push({ key: 'expense_pending', title: `${n} 张费用单等你审批`, detail: '预支、垫付、应酬', link: '/expenses?scope=all&status=pending', level: 'normal' });
  }
  if (hasRole(auth, 'finance')) {
    const n = await count(FILTERS.to_pay!);
    if (n) items.push({ key: 'expense_to_pay', title: `${n} 张费用单等你付款或退补`, detail: null, link: '/expenses?scope=all&status=to_pay', level: 'normal' });
  }
  const mine = await db.selectFrom('expenses').selectAll().where('created_by', '=', auth.userId).where('status', 'in', ['rejected', 'to_settle']).orderBy('id').limit(20).execute();
  for (const e of mine) {
    const back = e.reject_reason;
    items.push({
      key: `expense_${e.id}`,
      title: `${back ? '被驳回' : '花完了来报销'}：${EXPENSE_LABELS[e.type]} ${yuan(e.amount)} 元`,
      detail: back ? `原因：${back}` : e.reason.slice(0, 40),
      link: `/expenses/${e.id}`,
      level: back ? 'warn' : 'normal',
    });
  }
  return items;
}
