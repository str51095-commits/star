import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUser } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import type { DB } from '../db/index.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import { idParam } from '../lib/params.js';
import { cleanText, errMessage } from '../lib/text.js';
import { canView } from '../orders/service.js';
import { canSeeAccount, RECEIPT_FILE } from '../payments/service.js';
import { canViewExpense, EXPENSE_FILE, EXPENSE_RECEIPT } from '../expenses/service.js';
import { canSeeInvoice, INVOICE_FILE, PHOTO_FILE, REFUND_FILE } from '../receiving/service.js';
import { canViewProject, LIST_FILE } from '../projects/list.js';
import type { FileStorage } from './storage.js';

export const MAX_FILE = 20 * 1024 * 1024;

/** 看文件开头的字节判断真实类型，不相信文件名 */
export function sniff(b: Buffer): { mime: string; ext: string } | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (b.toString('latin1', 0, 5) === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  return null;
}

export function storageOrFail(storage: FileStorage | null): FileStorage {
  if (!storage) throw badRequest('还没有开通腾讯云 COS，暂时不能上传附件');
  return storage;
}

/** 把请求正文里的文件存进 COS，并登记一条附件记录 */
export async function saveAttachment(
  db: DB,
  storage: FileStorage | null,
  req: FastifyRequest,
  owner: { type: string; id: number; userId: number; photoOnly?: boolean },
): Promise<number> {
  const store = storageOrFail(storage);
  const body = req.body;
  if (!Buffer.isBuffer(body) || !body.length) throw badRequest('没有收到文件，请重新选择');
  const type = sniff(body);
  if (!type) throw badRequest('只能上传图片（JPG、PNG、WebP）或 PDF 文件');
  if (owner.photoOnly && !type.mime.startsWith('image/')) throw badRequest('这里要传照片，不能传 PDF');
  const rawName = cleanText(String((req.query as { name?: string }).name ?? '')).replace(/[\\/\u0000-\u001f"]/g, '_');
  const fileName = (rawName || `附件.${type.ext}`).slice(-200);
  const key = `${owner.type}/${owner.id}/${Date.now()}-${randomBytes(8).toString('hex')}.${type.ext}`;
  try {
    await store.put(key, body, type.mime);
  } catch (err) {
    req.log.error(`附件上传到 COS 失败：${errMessage(err)}`);
    throw new AppError(502, '文件没有传上去，请稍后再试');
  }
  const r = await db
    .insertInto('attachments')
    .values({
      owner_type: owner.type,
      owner_id: owner.id,
      storage_key: key,
      file_name: fileName,
      mime: type.mime,
      size: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
      uploaded_by: owner.userId,
    })
    .executeTakeFirstOrThrow();
  return Number(r.insertId);
}

/** 每类附件谁能看。没有登记的类型一律不能看。 */
const VIEWABLE_BY_ALL = new Set(['supplier_qualification']);

export async function attachmentRoutes(app: FastifyInstance, opts: { db: DB; storage: FileStorage | null }) {
  const { db, storage } = opts;

  async function viewable(auth: AuthInfo, a: { owner_type: string; owner_id: number }): Promise<boolean> {
    if (VIEWABLE_BY_ALL.has(a.owner_type)) return true;
    // 付款回单、退款凭证上有完整账号
    if (a.owner_type === RECEIPT_FILE || a.owner_type === REFUND_FILE) return canSeeAccount(auth);
    if (a.owner_type === EXPENSE_FILE || a.owner_type === EXPENSE_RECEIPT) {
      const e = await db.selectFrom('expenses').select('created_by').where('id', '=', a.owner_id).executeTakeFirst();
      return !!e && canViewExpense(auth, e);
    }
    if (a.owner_type === LIST_FILE) return canViewProject(auth, a.owner_id);
    let orderId = a.owner_id;
    if (a.owner_type === PHOTO_FILE) orderId = (await db.selectFrom('deliveries').select('order_id').where('id', '=', a.owner_id).executeTakeFirstOrThrow()).order_id;
    else if (a.owner_type !== 'order_contract' && a.owner_type !== INVOICE_FILE) return false;
    // 合同、到货照片：能看这张单的人就能看；发票上有供应商账号，仓管不能看
    const o = await db
      .selectFrom('purchase_orders')
      .select(['status', 'created_by', 'submitted_by', 'project_id'])
      .where('id', '=', orderId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    return !!o && canView(auth, o) && (a.owner_type !== INVOICE_FILE || canSeeInvoice(auth, o));
  }

  /** 看附件：先核对登录和权限，再由服务器从 COS 取出来，不给外部链接（D16） */
  app.get('/:id', async (req, reply) => {
    const auth = requireUser(req);
    const a = await db.selectFrom('attachments').selectAll().where('id', '=', idParam(req)).executeTakeFirst();
    if (!a || a.voided_at || !(await viewable(auth, a))) throw notFound('找不到这个附件');
    let body: Buffer;
    try {
      body = await storageOrFail(storage).get(a.storage_key);
    } catch (err) {
      if (err instanceof AppError) throw err;
      req.log.error(`从 COS 读取附件失败：${errMessage(err)}`);
      throw new AppError(502, '文件暂时打不开，请稍后再试');
    }
    return reply
      .header('Content-Type', a.mime)
      .header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(a.file_name)}`)
      .send(body);
  });
}
