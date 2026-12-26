import type { FastifyInstance } from 'fastify';
import { requireUser } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import { AppError, badRequest } from '../lib/errors.js';
import { errMessage, supplierKey } from '../lib/text.js';
import { findMaterial } from '../materials/service.js';
import type { ContractReader } from './run.js';

const MAX_FILE = 20 * 1024 * 1024;

/** 上传合同自动填单：只读内容，不保存文件，也不改数据库。填进单子前由人核对。 */
export async function contractRoutes(app: FastifyInstance, opts: { db: DB; read: ContractReader }) {
  const { db, read } = opts;
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE }, (_req, body, done) => done(null, body));

  app.post('/read', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    requireUser(req);
    if (!Buffer.isBuffer(req.body) || req.body.length < 100) throw badRequest('没有收到文件，请重新选择');
    let r;
    try {
      r = await read(req.body);
    } catch (err) {
      if (err instanceof AppError) throw err;
      // 只记出错原因，不记合同内容
      req.log.error(`读合同失败：${errMessage(err)}`);
      throw new AppError(500, '这份合同没有读出来，请换成更清楚的照片或 PDF，或者自己填写');
    }
    const supplier = r.supplier.name
      ? await db.selectFrom('suppliers').select(['id', 'name', 'status']).where('name_key', '=', supplierKey(r.supplier.name)).executeTakeFirst()
      : undefined;
    return {
      ...r,
      supplier: { ...r.supplier, match: supplier ?? null },
      items: await Promise.all(r.items.map(async (i) => ({ ...i, match: await findMaterial(db, i.name, i.spec) }))),
    };
  });
}
