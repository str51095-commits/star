import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth/guards.js';
import type { DB } from '../db/index.js';
import { badRequest, conflict } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam } from '../lib/params.js';
import { cleanText, isDuplicate } from '../lib/text.js';
import { runImport, type ImportResult } from './run.js';
import { buildTemplate, readWorkbook, SHEET_NAMES, tooLarge } from './sheets.js';

const MAX_SIZE = 2 * 1024 * 1024;

/** 只检查不导入：做完以后用它把事务撤回来 */
class DryRun extends Error {
  constructor(readonly result: ImportResult) {
    super('dry run');
  }
}

export async function importRoutes(app: FastifyInstance, opts: { db: DB }) {
  const { db } = opts;

  app.addHook('onRequest', async (req) => {
    requireRole(req, 'buyer', 'admin');
  });
  // 收得比 2MB 宽一些，超过时能告诉你原因
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 20 * 1024 * 1024 }, (_req, body, done) =>
    done(null, body),
  );

  app.get('/template', async (_req, reply) => {
    return reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="template.xlsx"; filename*=UTF-8''${encodeURIComponent('采购系统导入模板.xlsx')}`)
      .send(await buildTemplate());
  });

  app.post('/', { bodyLimit: 20 * 1024 * 1024 }, async (req) => {
    const auth = requireRole(req, 'buyer', 'admin');
    const query = req.query as { name?: string; mode?: string };
    const commit = query.mode === 'commit';
    const body = req.body;
    if (!Buffer.isBuffer(body) || !body.length) throw badRequest('没有收到文件，请重新选择');
    if (body.length > MAX_SIZE) throw tooLarge();
    const sheets = await readWorkbook(body);
    const fileName = cleanText(query.name ?? '').slice(-200) || '未命名.xlsx';
    try {
      const result = await db.transaction().execute(async (trx) => {
        // 一次只允许一个导入在跑：连点两次时，第二次会发现都已经有了，全部跳过
        await trx.selectFrom('settings').select('k').where('k', '=', 'import_lock').forUpdate().execute();
        const r = await runImport(trx, sheets, auth.userId, fileName);
        if (!commit) throw new DryRun(r);
        await writeLog(trx, {
          targetType: 'import',
          targetId: 0,
          action: 'import',
          operatorId: auth.userId,
          detail: {
            fileName,
            sheets: r.sheets.map((s) => ({ type: s.type, success: s.success, skipped: s.skipped, failed: s.errors.length })),
          },
          ip: req.ip,
        });
        return r;
      });
      return { committed: true, ...result };
    } catch (err) {
      if (err instanceof DryRun) return { committed: false, ...err.result };
      if (isDuplicate(err)) throw conflict('刚好有人在新增同样的供应商或物资，请再点一次');
      throw err;
    }
  });

  app.get('/', async () => {
    const rows = await db
      .selectFrom('import_batches as b')
      .innerJoin('users as u', 'u.id', 'b.imported_by')
      .select(['b.id', 'b.type', 'b.file_name', 'b.total_rows', 'b.success_rows', 'b.skipped_rows', 'b.failed_rows', 'b.created_at', 'u.name'])
      .orderBy('b.id', 'desc')
      .limit(50)
      .execute();
    return {
      items: rows.map((r) => ({
        id: r.id,
        typeLabel: SHEET_NAMES[r.type],
        fileName: r.file_name,
        total: r.total_rows,
        success: r.success_rows,
        skipped: r.skipped_rows,
        failed: r.failed_rows,
        by: r.name,
        createdAt: r.created_at,
      })),
    };
  });

  app.get('/:id/errors', async (req) => {
    const row = await db.selectFrom('import_batches').select('errors').where('id', '=', idParam(req)).executeTakeFirst();
    return { errors: row?.errors ?? [] };
  });
}
