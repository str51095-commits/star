import type { FastifyInstance } from 'fastify';
import { sql, type ExpressionBuilder } from 'kysely';
import { z } from 'zod';
import { hasRole, requireRole, requireUser } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import type { Database, SupplierStatus } from '../db/schema.js';
import { MAX_FILE, saveAttachment, storageOrFail } from '../files/attachments.js';
import type { FileStorage } from '../files/storage.js';
import { daysUntil } from '../lib/dates.js';
import type { SecretBox } from '../lib/secretbox.js';
import { supplierAccounts } from '../payments/service.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam, pageQuery } from '../lib/params.js';
import { cleanText, isDuplicate, searchPatterns, supplierKey } from '../lib/text.js';
import { parse } from '../lib/validate.js';
import { pricePoints } from '../materials/prices.js';
import { supplierStats } from '../stats/service.js';
import {
  BANK_ACCOUNT_MESSAGE,
  insertSupplier,
  isCreditCode,
  isPhoneLike,
  looksLikeBankAccount,
  normalizeCreditCode,
  SUPPLIER_STATUS_LABELS,
  supplierValues,
  type SupplierInput,
} from './service.js';

const optional = (label: string, max: number) =>
  z
    .string()
    .transform(cleanText)
    .pipe(z.string().max(max, `${label}最多 ${max} 个字`))
    .nullish()
    .transform((v) => v || null);
const required = (label: string, max: number) =>
  z
    .string(`请填写${label}`)
    .transform(cleanText)
    .pipe(z.string().min(1, `请填写${label}`).max(max, `${label}最多 ${max} 个字`));

const schema = z.object({
  name: required('公司全称', 100),
  contact: required('联系人', 50),
  phone: required('电话', 50).refine(isPhoneLike, '电话格式不对'),
  creditCode: z
    .string()
    .nullish()
    .transform((v) => (v ? normalizeCreditCode(v) : '') || null)
    .refine((v) => v === null || isCreditCode(v), '统一社会信用代码应该是 18 位数字和大写字母，请核对'),
  address: optional('地址', 200),
  mainProducts: optional('主营物资', 300),
  invoiceInfo: optional('开票信息', 500),
});

/** 查重：公司全称或统一社会信用代码相同 */
async function duplicateError(db: DB, s: SupplierInput, selfId = 0) {
  const row = await db
    .selectFrom('suppliers')
    .select(['id', 'name', 'name_key'])
    .where((eb) => eb.or([eb('name_key', '=', supplierKey(s.name)), ...(s.creditCode ? [eb('credit_code', '=', s.creditCode)] : [])]))
    .where('id', '!=', selfId)
    .orderBy('id')
    .executeTakeFirst();
  if (!row) return conflict('这家供应商已经有了');
  const why = row.name_key === supplierKey(s.name) ? '公司全称' : '统一社会信用代码';
  return conflict(`已经有${why}一样的供应商：${row.name}`, { existingId: row.id });
}

function checkNoBankAccount(s: SupplierInput) {
  const fields: Array<[string, string | null]> = [
    ['开票信息', s.invoiceInfo],
    ['主营物资', s.mainProducts],
    ['地址', s.address],
  ];
  for (const [label, v] of fields) {
    if (v && looksLikeBankAccount(v, s.creditCode)) throw badRequest(label + BANK_ACCOUNT_MESSAGE);
  }
}

export async function supplierRoutes(app: FastifyInstance, opts: { db: DB; storage: FileStorage | null; box: SecretBox }) {
  const { db, storage, box } = opts;

  app.get('/', async (req) => {
    requireUser(req);
    const { q, limit, offset } = pageQuery(req);
    const status = String((req.query as { status?: string }).status ?? '');
    const filter = (eb: ExpressionBuilder<Database, 'suppliers'>) =>
      eb.and([
        ...(status in SUPPLIER_STATUS_LABELS ? [eb('status', '=', status as SupplierStatus)] : []),
        ...searchPatterns(q).map((p) => eb('search_text', 'like', p)),
      ]);
    const total = await db.selectFrom('suppliers').select(sql<number>`count(*)`.as('n')).where(filter).executeTakeFirstOrThrow();
    const rows = await db
      .selectFrom('suppliers')
      .select(['id', 'name', 'status', 'contact', 'phone', 'main_products'])
      .where(filter)
      .orderBy(sql`field(status, 'normal', 'new', 'paused', 'blacklisted')`)
      .orderBy(sql`convert(name using gbk)`)
      .orderBy('id')
      .limit(limit)
      .offset(offset)
      .execute();
    return {
      total: Number(total.n),
      items: rows.map((r) => ({
        id: r.id,
        name: r.name,
        status: r.status,
        statusLabel: SUPPLIER_STATUS_LABELS[r.status],
        contact: r.contact,
        phone: r.phone,
        mainProducts: r.main_products,
      })),
    };
  });

  app.get('/:id', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    const s = await db
      .selectFrom('suppliers as s')
      .leftJoin('users as u', 'u.id', 's.status_by')
      .selectAll('s')
      .select('u.name as status_by_name')
      .where('s.id', '=', id)
      .executeTakeFirst();
    if (!s) throw notFound('找不到这家供应商');
    const quals = await db
      .selectFrom('supplier_qualifications')
      .select(['id', 'type', 'name', 'expires_on'])
      .where('supplier_id', '=', id)
      .where('voided_at', 'is', null)
      .orderBy('type')
      .orderBy('id')
      .execute();
    const files = quals.length
      ? await db
          .selectFrom('attachments')
          .select(['id', 'owner_id', 'file_name', 'mime', 'size'])
          .where('owner_type', '=', 'supplier_qualification')
          .where(
            'owner_id',
            'in',
            quals.map((x) => x.id),
          )
          .where('voided_at', 'is', null)
          .orderBy('id')
          .execute()
      : [];
    // 合作统计和历史成交价，只有这几个角色能看
    const canStats = hasRole(auth, 'gm', 'buyer', 'finance', 'admin');
    const prices = canStats
      ? (await pricePoints(db, { supplierId: id })).slice(0, 200)
      : null;
    // 收款账户不属于公开档案：采购员看后 4 位，财务、总经理和管理员看完整的
    const accounts = canStats ? await supplierAccounts(db, auth, box, id) : null;
    // 采购员看次数、准时率、合格率和评分，花了多少钱只给总经理、管理员和财务看
    const stats = canStats ? await supplierStats(db, id) : null;
    const hideMoney = !hasRole(auth, 'gm', 'finance') && { amount: null, refund: null, unreceived: null };
    return {
      stats: stats && { ...stats, ...hideMoney },
      accounts,
      supplier: {
        id: s.id,
        name: s.name,
        creditCode: s.credit_code,
        contact: s.contact,
        phone: s.phone,
        address: s.address,
        mainProducts: s.main_products,
        invoiceInfo: s.invoice_info,
        status: s.status,
        statusLabel: SUPPLIER_STATUS_LABELS[s.status],
        statusReason: s.status_reason,
        statusBy: s.status_by_name,
        statusAt: s.status_at,
      },
      qualifications: quals.map((x) => ({
        id: x.id,
        type: x.type,
        name: x.name,
        expiresOn: x.expires_on,
        daysLeft: x.expires_on ? daysUntil(x.expires_on) : null,
        files: files.filter((f) => f.owner_id === x.id).map((f) => ({ id: f.id, name: f.file_name, mime: f.mime, size: f.size })),
      })),
      prices:
        prices?.map((p) => ({
          key: p.key,
          date: p.date,
          materialId: p.materialId,
          material: p.material,
          priceUnit: p.priceUnit,
          unitPrice: p.unitPrice,
          quantity: p.quantity,
          project: p.project,
        })) ?? null,
      filesEnabled: storage !== null,
      can: { edit: hasRole(auth, 'buyer', 'admin'), setStatus: hasRole(auth, 'gm', 'admin') },
    };
  });

  /** 快速新增：所有员工都可以，只填全称、联系人和电话；其他资料由采购员、管理员补 */
  app.post('/', async (req) => {
    const auth = requireUser(req);
    const b = parse(schema, req.body);
    if (!hasRole(auth, 'buyer', 'admin') && (b.creditCode || b.address || b.mainProducts || b.invoiceInfo)) {
      throw forbidden('新增供应商只需要填全称、联系人和电话，其他资料由采购员补充');
    }
    checkNoBankAccount(b);
    try {
      const id = await db.transaction().execute(async (trx) => {
        const newId = await insertSupplier(trx, b, auth.userId);
        await writeLog(trx, {
          targetType: 'supplier',
          targetId: newId,
          action: 'create',
          operatorId: auth.userId,
          toStatus: 'new',
          detail: { ...b },
          ip: req.ip,
        });
        return newId;
      });
      return { id };
    } catch (err) {
      if (isDuplicate(err)) throw await duplicateError(db, b);
      throw err;
    }
  });

  app.put('/:id', async (req) => {
    const auth = requireRole(req, 'buyer', 'admin');
    const id = idParam(req);
    const b = parse(schema, req.body);
    checkNoBankAccount(b);
    try {
      await db.transaction().execute(async (trx) => {
        const old = await trx.selectFrom('suppliers').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
        if (!old) throw notFound('找不到这家供应商');
        const next = supplierValues(b);
        await trx.updateTable('suppliers').set({ ...next, updated_by: auth.userId }).where('id', '=', id).execute();
        const changes = Object.fromEntries(
          Object.entries(next)
            .filter(([k, v]) => k !== 'search_text' && k !== 'name_key' && old[k as keyof typeof next] !== v)
            .map(([k, v]) => [k, [old[k as keyof typeof next], v]]),
        );
        await writeLog(trx, { targetType: 'supplier', targetId: id, action: 'update', operatorId: auth.userId, detail: { changes }, ip: req.ip });
      });
    } catch (err) {
      if (isDuplicate(err)) throw await duplicateError(db, b, id);
      throw err;
    }
    return { ok: true };
  });

  /** 暂停、拉黑、恢复：总经理和管理员，必须写原因（B13） */
  app.post('/:id/status', async (req) => {
    const auth = requireRole(req, 'gm', 'admin');
    const id = idParam(req);
    const b = parse(
      z.object({
        status: z.enum(['normal', 'paused', 'blacklisted'], '状态不正确'),
        reason: required('原因', 200),
      }),
      req.body,
    );
    await db.transaction().execute(async (trx) => {
      const s = await trx.selectFrom('suppliers').select(['status', 'approved_at']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!s) throw notFound('找不到这家供应商');
      const blocked = s.status === 'paused' || s.status === 'blacklisted';
      if (b.status === 'normal' && !blocked) throw badRequest('这家供应商没有被暂停或拉黑');
      // 从没被批准过的，恢复后仍然是"新供应商"，审批时照样会标出来
      const next: SupplierStatus = b.status === 'normal' && !s.approved_at ? 'new' : b.status;
      if (next === s.status) throw badRequest(`现在已经是"${SUPPLIER_STATUS_LABELS[next]}"了`);
      await trx
        .updateTable('suppliers')
        .set({ status: next, status_reason: b.reason, status_by: auth.userId, status_at: new Date() })
        .where('id', '=', id)
        .execute();
      await writeLog(trx, {
        targetType: 'supplier',
        targetId: id,
        action: 'set_status',
        operatorId: auth.userId,
        fromStatus: s.status,
        toStatus: next,
        detail: { reason: b.reason },
        ip: req.ip,
      });
    });
    return { ok: true };
  });

  app.post('/:id/qualifications', async (req) => {
    const auth = requireRole(req, 'buyer', 'admin');
    const id = idParam(req);
    const b = parse(
      z.object({
        type: z.enum(['license', 'cert'], '请选择类型'),
        name: required('名称', 100),
        expiresOn: z.iso.date('到期日不正确').nullish(),
      }),
      req.body,
    );
    const s = await db.selectFrom('suppliers').select('id').where('id', '=', id).executeTakeFirst();
    if (!s) throw notFound('找不到这家供应商');
    const qid = await db.transaction().execute(async (trx) => {
      const r = await trx
        .insertInto('supplier_qualifications')
        .values({ supplier_id: id, type: b.type, name: b.name, expires_on: b.expiresOn ?? null, created_by: auth.userId })
        .executeTakeFirstOrThrow();
      await writeLog(trx, {
        targetType: 'supplier',
        targetId: id,
        action: 'add_qualification',
        operatorId: auth.userId,
        detail: { qualificationId: Number(r.insertId), ...b },
        ip: req.ip,
      });
      return Number(r.insertId);
    });
    return { id: qid };
  });

  const liveQualification = async (supplierId: number, qid: number) => {
    const row = await db
      .selectFrom('supplier_qualifications')
      .select(['id', 'name'])
      .where('id', '=', qid)
      .where('supplier_id', '=', supplierId)
      .where('voided_at', 'is', null)
      .executeTakeFirst();
    if (!row) throw notFound('找不到这份资质');
    return row;
  };

  app.post('/:id/qualifications/:qid/void', async (req) => {
    const auth = requireRole(req, 'buyer', 'admin');
    const id = idParam(req);
    const q = await liveQualification(id, idParam(req, 'qid'));
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable('supplier_qualifications')
        .set({ voided_by: auth.userId, voided_at: new Date() })
        .where('id', '=', q.id)
        .where('voided_at', 'is', null)
        .execute();
      await writeLog(trx, {
        targetType: 'supplier',
        targetId: id,
        action: 'void_qualification',
        operatorId: auth.userId,
        detail: { qualificationId: q.id, name: q.name },
        ip: req.ip,
      });
    });
    return { ok: true };
  });

  await app.register(async (sub) => {
    // 先核对身份再接收文件，没权限的人传不进来
    sub.addHook('onRequest', async (req) => {
      requireRole(req, 'buyer', 'admin');
    });
    sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE }, (_req, body, done) => done(null, body));
    sub.post('/:id/qualifications/:qid/files', { bodyLimit: MAX_FILE }, async (req) => {
      const auth = requireRole(req, 'buyer', 'admin');
      storageOrFail(storage);
      const id = idParam(req);
      const q = await liveQualification(id, idParam(req, 'qid'));
      const fileId = await saveAttachment(db, storage, req, { type: 'supplier_qualification', id: q.id, userId: auth.userId });
      await writeLog(db, {
        targetType: 'supplier',
        targetId: id,
        action: 'add_file',
        operatorId: auth.userId,
        detail: { qualificationId: q.id, attachmentId: fileId },
        ip: req.ip,
      });
      return { id: fileId };
    });
  });
}
