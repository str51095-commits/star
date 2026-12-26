import type { FastifyInstance } from 'fastify';
import { requireUser } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import { trimDecimal } from '../lib/decimal.js';
import { AppError, badRequest } from '../lib/errors.js';
import { errMessage, materialKey, supplierKey } from '../lib/text.js';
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
      items: await Promise.all(r.items.map(async (i) => ({ ...i, match: await findMaterial(i.name, i.spec) }))),
    };
  });

  /** 名称和规格都一样才算同一种，别名也算；不像的不自动选，由人来选 */
  async function findMaterial(name: string, spec: string) {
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
}
