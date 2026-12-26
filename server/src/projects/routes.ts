import type { FastifyInstance } from 'fastify';
import { sql, type SqlBool, type Transaction } from 'kysely';
import { z } from 'zod';
import { hasRole, requireRole, requireUser } from '../auth/guards.js';
import type { ListReader } from '../contracts/run.js';
import type { DB } from '../db/index.js';
import type { Database } from '../db/schema.js';
import { MAX_FILE, saveAttachment, storageOrFail } from '../files/attachments.js';
import type { FileStorage } from '../files/storage.js';
import { fromScaled, toScaled } from '../lib/decimal.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { writeLog } from '../lib/oplog.js';
import { idParam } from '../lib/params.js';
import { cleanText, errMessage, isDuplicate, materialKey, normalizeUnit, supplierKey } from '../lib/text.js';
import { parse } from '../lib/validate.js';
import { findMaterial, insertMaterial } from '../materials/service.js';
import { APPROVED_STATUSES } from '../materials/prices.js';
import { UNRECEIVED, yuan } from '../orders/service.js';
import { stockOf } from '../stock/service.js';
import { canEditList, canSeeSpending, canViewProject, currentList, LIST_FILE, listItems, listProgress, usedValue } from './list.js';

/** 谁能添加项目、标记结束（B6） */
const MANAGERS = ['gm', 'buyer', 'admin'] as const;

const text = (label: string, max: number) =>
  z
    .string(`请填写${label}`)
    .transform(cleanText)
    .pipe(z.string().max(max, `${label}最多 ${max} 个字`));
const idNumber = z.number().int().positive().max(4294967295);
const listSchema = z.object({
  clientKey: z.string('请刷新页面后重试').regex(/^[\w-]{8,40}$/, '请刷新页面后重试'),
  /** 打开页面时是第几版，没有清单是 0；别人先改过就不能盖掉 */
  baseVersion: z.number('请刷新页面后重试').int().min(0),
  items: z
    .array(
      z.object({
        /** 空的表示物资库里还没有，保存时加进去 */
        materialId: idNumber.nullable(),
        group: text('分组', 60).default(''),
        name: text('名称', 100),
        spec: text('规格', 150).default(''),
        unit: z.string('请填写单位').transform(normalizeUnit).pipe(z.string().max(10, '单位最多 10 个字')),
        quantity: text('数量', 30),
      }),
    )
    .max(300, '一份清单最多 300 种材料'),
});

const LOGS: Record<string, string> = { create: '新增项目', rename: '改名', end: '标记已结束', reopen: '恢复为进行中', set_manager: '指定项目经理', save_list: '保存用料清单', add_list_file: '上传清单原件' };

/** 清单里的新材料放进物资库时归到哪一类，不确定的放"其他" */
function categoryOf(name: string): string {
  // 看最后几个字："电缆标牌""导轨接地线"不是电缆、支架
  const n = name.replace(/[(（].*$/, '').trim();
  if (/组件$/.test(n)) return '组件';
  if (/逆变器$/.test(n)) return '逆变器';
  if (/并网[柜箱]$/.test(n)) return '并网柜';
  if (/[电线]缆$/.test(n)) return '电缆';
  if (/(支架|导轨|支座|压块)$/.test(n) && !/桥架/.test(n)) return '支架';
  return '其他';
}
/** 组件按瓦计价、按块存：规格里写明了每块多少瓦才这样建，不然按清单上的单位 */
function unitsOf(category: string, unit: string, spec: string) {
  const watts = new Set([...spec.matchAll(/(?<![\dA-Za-z-])(\d{3})\s*Wp?(?![A-Za-z])/g)].map((m) => m[1]!));
  if (category === '组件' && unit === '块' && watts.size === 1) return { priceUnit: 'W', stockUnit: unit, unitsPerStock: [...watts][0]! };
  return { priceUnit: unit, stockUnit: unit, unitsPerStock: '1' };
}

const nameSchema = z.object({
  name: z
    .string('请填写项目名称')
    .transform(cleanText)
    .pipe(z.string().min(1, '请填写项目名称').max(100, '项目名称最多 100 个字')),
});

/** 停用的、取消了项目经理岗位的，已经管不了这个项目，不再显示他的名字 */
const stillManager = sql<SqlBool>`u.status = 'active' and exists (select 1 from user_roles r where r.user_id = u.id and r.role = 'pm' and r.revoked_at is null)`;

export async function projectRoutes(app: FastifyInstance, opts: { db: DB; storage: FileStorage | null; read: ListReader }) {
  const { db, storage, read } = opts;

  /** 填单时只列进行中的；?all=1 连已结束的一起列 */
  app.get('/', async (req) => {
    const auth = requireUser(req);
    const { all, mine } = req.query as { all?: string; mine?: string };
    let q = db
      .selectFrom('projects as p')
      .leftJoin('users as u', (j) => j.onRef('u.id', '=', 'p.manager_id').on(stillManager))
      .leftJoin('project_lists as l', 'l.active_project_id', 'p.id')
      .select(['p.id', 'p.name', 'p.status', 'p.is_stock', 'p.created_at', 'p.ended_at', 'u.name as manager', 'l.version as list']);
    if (all !== '1') q = q.where('p.status', '=', 'active');
    // 项目页面：只列自己能打开的
    const seeAll = hasRole(auth, 'gm', 'buyer', 'finance', 'warehouse');
    if (mine === '1' && !seeAll) q = q.where((eb) => (auth.managed.length ? eb('p.id', 'in', auth.managed) : sql<boolean>`false`));
    const rows = await q.orderBy('p.status').orderBy('p.is_stock').orderBy('p.id', 'desc').execute();
    return {
      items: rows.map((r) => ({ id: r.id, name: r.name, status: r.status, isStock: !!r.is_stock, createdAt: r.created_at, endedAt: r.ended_at, manager: r.manager, hasList: r.list !== null })),
      canManage: hasRole(auth, ...MANAGERS),
    };
  });

  app.post('/', async (req) => {
    const auth = requireRole(req, ...MANAGERS);
    const { name } = parse(nameSchema, req.body);
    try {
      const id = await db.transaction().execute(async (trx) => {
        const r = await trx.insertInto('projects').values({ name, name_key: supplierKey(name), created_by: auth.userId }).executeTakeFirstOrThrow();
        await writeLog(trx, { targetType: 'project', targetId: Number(r.insertId), action: 'create', operatorId: auth.userId, detail: { name }, ip: req.ip });
        return Number(r.insertId);
      });
      return { id };
    } catch (err) {
      if (isDuplicate(err)) throw conflict('已经有同名的项目了（可能标了"已结束"）');
      throw err;
    }
  });

  /** 改名：单据按编号认项目，以前的单据上也跟着显示新名字，旧名字留在操作记录里 */
  app.post('/:id/name', async (req) => {
    const auth = requireRole(req, ...MANAGERS);
    const id = idParam(req);
    const { name } = parse(nameSchema, req.body);
    try {
      await db.transaction().execute(async (trx) => {
        const p = await trx.selectFrom('projects').select(['name', 'is_stock']).where('id', '=', id).forUpdate().executeTakeFirst();
        if (!p) throw notFound('找不到这个项目');
        if (p.is_stock) throw badRequest('"仓库备货"是固定项目，不能改名');
        if (p.name === name) return;
        await trx.updateTable('projects').set({ name, name_key: supplierKey(name) }).where('id', '=', id).execute();
        await writeLog(trx, { targetType: 'project', targetId: id, action: 'rename', operatorId: auth.userId, detail: { from: p.name, to: name }, ip: req.ip });
      });
    } catch (err) {
      if (isDuplicate(err)) throw conflict('已经有同名的项目了（可能标了"已结束"）');
      throw err;
    }
    return { ok: true };
  });

  for (const [path, to] of [
    ['end', 'ended'],
    ['reopen', 'active'],
  ] as const) {
    app.post(`/:id/${path}`, async (req) => {
      const auth = requireRole(req, ...MANAGERS);
      const id = idParam(req);
      const { confirmed } = parse(z.object({ confirmed: z.boolean().default(false) }), req.body ?? {});
      await db.transaction().execute(async (trx) => {
        const p = await trx.selectFrom('projects').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
        if (!p) throw notFound('找不到这个项目');
        if (p.is_stock) throw badRequest('"仓库备货"是固定项目，不能结束');
        if (p.status === to) return;
        const ended = to === 'ended';
        const open = ended && !confirmed ? await openOf(trx, id) : '';
        if (open) throw conflict(`这个项目${open}。确定要结束吗？`, { unfinished: open });
        await trx
          .updateTable('projects')
          .set({ status: to, ended_by: ended ? auth.userId : null, ended_at: ended ? new Date() : null })
          .where('id', '=', id)
          .execute();
        await writeLog(trx, { targetType: 'project', targetId: id, action: path, operatorId: auth.userId, fromStatus: p.status, toStatus: to, ip: req.ip });
      });
      return { ok: true };
    });
  }

  /** 结束项目以前看一眼还有什么没办完 */
  async function openOf(trx: Transaction<Database>, id: number): Promise<string> {
    const o = await trx
      .selectFrom('purchase_orders')
      .select([
        sql<number>`coalesce(sum(status in ('to_fill', 'pending', 'revising')), 0)`.as('deciding'),
        sql<number>`coalesce(sum(status = 'to_pay'), 0)`.as('to_pay'),
        sql<number>`coalesce(sum(status in (${sql.join(UNRECEIVED)})), 0)`.as('coming'),
      ])
      .where('project_id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow();
    const r = await trx.selectFrom('stock_requests').select(sql<number>`count(*)`.as('n')).where('project_id', '=', id).where('status', '=', 'pending').executeTakeFirstOrThrow();
    const parts = [
      [o.deciding, '张采购单没批'],
      [o.to_pay, '张没付款'],
      [o.coming, '张货没到齐或没处理完'],
      [r.n, '张领用或退库没确认'],
    ].filter(([n]) => Number(n));
    return parts.length ? `还有 ${parts.map(([n, w]) => `${n} ${w}`).join('、')}` : '';
  }

  // ---------- 项目页面：清单、领用、花费 ----------

  app.get('/:id', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    if (!canViewProject(auth, id)) throw notFound('找不到这个项目，或者你没有权限看');
    const p = await db.selectFrom('projects as p').leftJoin('users as u', (j) => j.onRef('u.id', '=', 'p.manager_id').on(stillManager)).select(['p.id', 'p.name', 'p.status', 'p.is_stock', 'u.id as manager_id', 'u.name as manager']).where('p.id', '=', id).executeTakeFirst();
    if (!p) throw notFound('找不到这个项目');
    const list = p.is_stock ? undefined : await currentList(db, id);
    const [progress, files, managers, logs, spending] = await Promise.all([
      p.is_stock ? { items: [], extra: [] } : listProgress(db, id, list?.id ?? null),
      db.selectFrom('attachments').select(['id', 'file_name', 'mime', 'size', 'created_at']).where('owner_type', '=', LIST_FILE).where('owner_id', '=', id).where('voided_at', 'is', null).orderBy('id', 'desc').execute(),
      hasRole(auth, 'gm') ? managerOptions() : null,
      db.selectFrom('operation_logs as l').leftJoin('users as u', 'u.id', 'l.operator_id').select(['l.id', 'l.action', 'l.detail', 'l.created_at', 'u.name']).where('l.target_type', '=', 'project').where('l.target_id', '=', String(id)).orderBy('l.id', 'desc').limit(30).execute(),
      canSeeSpending(auth) && !p.is_stock ? spendingOf(id) : null,
    ]);
    const stock = await stockOf(db, progress.items.map((i) => i.materialId));
    const active = p.status === 'active' && !p.is_stock;
    return {
      project: { id: p.id, name: p.name, status: p.status, isStock: !!p.is_stock, managerId: p.manager_id, manager: p.manager },
      list: list ? { version: list.version, by: list.by, at: list.created_at, items: progress.items.map((i) => ({ ...i, stock: stock(i.materialId) })) } : null,
      extra: progress.extra,
      files: files.map((f) => ({ id: f.id, name: f.file_name, mime: f.mime, size: f.size, at: f.created_at })),
      spending,
      managers,
      logs: logs.map((l) => ({ id: l.id, label: LOGS[l.action] ?? l.action, note: noteOf(l.action, l.detail as Record<string, unknown> | null), operator: l.name, at: l.created_at })),
      can: { editList: active && canEditList(auth, id), assign: active && hasRole(auth, 'gm'), issue: active },
    };
  });

  function noteOf(action: string, d: Record<string, unknown> | null): string {
    if (!d) return '';
    if (action === 'rename') return `${d.from} → ${d.to}`;
    if (action === 'set_manager') return String(d.name ?? '不指定');
    if (action !== 'save_list') return '';
    const parts = [
      [d.added, '新增'],
      [d.removed, '去掉'],
      [d.changed, '改数量'],
    ].filter(([n]) => n);
    return [`第 ${d.version} 版，共 ${d.items} 种`, ...(d.version === 1 ? [] : parts.map(([n, w]) => `${w} ${n} 种`))].join('，');
  }

  const managerOptions = () =>
    db.selectFrom('users as u').innerJoin('user_roles as r', 'r.user_id', 'u.id').select(['u.id', 'u.name']).where('u.status', '=', 'active').where('r.role', '=', 'pm').where('r.revoked_at', 'is', null).orderBy('u.id').execute();

  /** 批准过的采购单（作废、撤回修改的不算），加上挂在这个项目上的费用实际付出去的钱 */
  async function spendingOf(id: number) {
    const [used, o, e] = await Promise.all([
      usedValue(db, id),
      db
        .selectFrom('purchase_orders as o')
        .leftJoin('payments as y', 'y.active_order_id', 'o.id')
        .select((eb) => [eb.fn.count<number>('o.id').as('n'), eb.fn.sum<string | null>('o.approved_amount').as('approved'), eb.fn.sum<string | null>('y.amount').as('paid')])
        .select(sql<string>`coalesce(sum((select sum(r.amount) from refunds r where r.order_id = o.id and r.voided_at is null)), 0)`.as('refund'))
        .where('o.project_id', '=', id)
        .where('o.status', 'in', APPROVED_STATUSES)
        .where('o.approved_at', 'is not', null)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('expense_payments as y')
        .innerJoin('expenses as x', 'x.id', 'y.expense_id')
        .select(sql<string>`coalesce(sum(if(y.kind = 'refund', -y.amount, y.amount)), 0)`.as('paid'))
        .where('x.project_id', '=', id)
        .where('y.voided_at', 'is', null)
        .executeTakeFirstOrThrow(),
    ]);
    const paid = BigInt(o.paid ?? 0) - BigInt(o.refund);
    return { orders: Number(o.n), approved: yuan(BigInt(o.approved ?? 0)), paid: yuan(paid), expenses: yuan(BigInt(e.paid)), total: yuan(paid + BigInt(e.paid)), used: yuan(used.fen), unpriced: used.unpriced };
  }

  app.post('/:id/manager', async (req) => {
    const auth = requireRole(req, 'gm');
    const id = idParam(req);
    const { userId } = parse(z.object({ userId: idNumber.nullable() }), req.body);
    const to = userId ? (await managerOptions()).find((u) => u.id === userId) : null;
    if (to === undefined) throw badRequest('这个人没有"项目经理"岗位，请先到员工管理里加上');
    await db.transaction().execute(async (trx) => {
      const p = await lockProject(trx, id);
      if (p.manager_id === userId) return;
      await trx.updateTable('projects').set({ manager_id: userId }).where('id', '=', id).execute();
      await writeLog(trx, { targetType: 'project', targetId: id, action: 'set_manager', operatorId: auth.userId, detail: { from: p.manager_id, to: userId, name: to?.name ?? null }, ip: req.ip });
    });
    return { ok: true };
  });

  async function lockProject(trx: Transaction<Database>, id: number) {
    const p = await trx.selectFrom('projects').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (!p) throw notFound('找不到这个项目');
    if (p.is_stock) throw badRequest(`"${p.name}"不是真正的项目，不用填清单`);
    if (p.status !== 'active') throw badRequest(`项目"${p.name}"已经结束，要改请先恢复`);
    return p;
  }

  /** 保存清单。每次存成新的一版，旧的留着 */
  app.post('/:id/list', async (req) => {
    const auth = requireUser(req);
    const id = idParam(req);
    if (!canEditList(auth, id)) throw forbidden('只有这个项目的项目经理、总经理和管理员能改清单');
    const b = parse(listSchema, req.body);
    const existing = () => db.selectFrom('project_lists').select('version').where('created_by', '=', auth.userId).where('client_key', '=', b.clientKey).where('project_id', '=', id).executeTakeFirst();
    const before = await existing();
    if (before) return { version: before.version };
    if (!b.items.length) throw badRequest('清单里还没有材料');
    try {
      return await db.transaction().setIsolationLevel('read committed').execute(async (trx) => {
        await lockProject(trx, id);
        const old = await currentList(trx, id);
        if ((old?.version ?? 0) !== b.baseVersion) throw conflict('清单刚刚被别人改过，请刷新后再改');
        const seen = new Map<number, number>();
        const rows = [];
        for (const [n, i] of b.items.entries()) {
          const where = `第 ${n + 1} 行${i.name ? `"${i.name}"` : ''}`;
          if (!i.name) throw badRequest(`${where}没有填名称`);
          if (!i.unit) throw badRequest(`${where}没有填单位`);
          const q = toScaled(i.quantity, 3);
          if (!q) throw badRequest(`${where}的数量请填大于 0 的数字，最多 3 位小数`);
          const materialId = await materialFor(trx, i, where, auth.userId, req.ip);
          const twin = seen.get(materialId);
          if (twin !== undefined) throw badRequest(`第 ${twin + 1} 行和第 ${n + 1} 行是同一种物资，请合成一行`);
          seen.set(materialId, n);
          rows.push({ seq: n + 1, group_name: i.group, material_id: materialId, name: i.name, spec: i.spec, stock_unit: i.unit, quantity: fromScaled(q, 3) });
        }
        const last = old ? await listItems(trx, old.id) : [];
        const was = new Map(last.map((i) => [i.material_id, toScaled(i.quantity, 3)]));
        if (old) await trx.updateTable('project_lists').set({ replaced_by: auth.userId, replaced_at: new Date() }).where('id', '=', old.id).execute();
        const version = (old?.version ?? 0) + 1;
        const r = await trx.insertInto('project_lists').values({ project_id: id, version, client_key: b.clientKey, created_by: auth.userId, replaced_by: null, replaced_at: null }).executeTakeFirstOrThrow();
        await trx.insertInto('project_list_items').values(rows.map((x) => ({ ...x, list_id: Number(r.insertId) }))).execute();
        await writeLog(trx, {
          targetType: 'project',
          targetId: id,
          action: 'save_list',
          operatorId: auth.userId,
          detail: {
            version,
            items: rows.length,
            added: rows.filter((x) => !was.has(x.material_id)).length,
            removed: [...was.keys()].filter((m) => !seen.has(m)).length,
            changed: rows.filter((x) => was.has(x.material_id) && was.get(x.material_id) !== toScaled(x.quantity, 3)).length,
          },
          ip: req.ip,
        });
        return { version };
      });
    } catch (err) {
      // 手快点了几次：后几次等第一次存好以后，会撞上编号或者版本，都返回第一次存的
      const same = await existing();
      if (same) return { version: same.version };
      if (isDuplicate(err)) throw conflict('刚刚有人改了清单或者物资库，请再点一次保存');
      throw err;
    }
  });

  /** 清单上的一行对应物资库里的哪一种；没有的加进去。数量要和仓库用同一个单位，不然没法比 */
  async function materialFor(trx: Transaction<Database>, i: { materialId: number | null; name: string; spec: string; unit: string }, where: string, userId: number, ip: string): Promise<number> {
    let m = i.materialId ? await trx.selectFrom('materials').select(['id', 'name', 'stock_unit', 'status', 'merged_into']).where('id', '=', i.materialId).executeTakeFirst() : undefined;
    if (i.materialId && m?.status === 'merged') m = await trx.selectFrom('materials').select(['id', 'name', 'stock_unit', 'status', 'merged_into']).where('id', '=', m.merged_into!).executeTakeFirst();
    if (i.materialId && m?.status !== 'active') throw badRequest(`${where}对应的物资在物资库里找不到了，请重新选择`);
    const found = m ? { id: m.id, stockUnit: m.stock_unit } : await findMaterial(trx, i.name, i.spec);
    if (found) {
      if (found.stockUnit !== i.unit) throw badRequest(`${where}：物资库里这种物资按"${found.stockUnit}"算库存，清单上写的是"${i.unit}"。请把数量换算成"${found.stockUnit}"`);
      return found.id;
    }
    const category = categoryOf(i.name);
    const units = unitsOf(category, i.unit, i.spec);
    const id = await insertMaterial(trx, { name: i.name, spec: i.spec, category, ...units }, userId);
    await writeLog(trx, { targetType: 'material', targetId: id, action: 'create', operatorId: userId, detail: { name: i.name, spec: i.spec, category, ...units, from: 'project_list' }, ip });
    return id;
  }

  // 收文件的两个接口：先核对权限再接收
  await app.register(async (sub) => {
    sub.addHook('onRequest', async (req) => {
      if (!canEditList(requireUser(req), idParam(req))) throw forbidden('只有这个项目的项目经理、总经理和管理员能上传清单');
    });
    sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE }, (_req, body, done) => done(null, body));

    /** 读清单：只读内容，不保存，由人核对以后再存 */
    sub.post('/:id/list/read', { bodyLimit: MAX_FILE, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
      if (!Buffer.isBuffer(req.body) || req.body.length < 100) throw badRequest('没有收到文件，请重新选择');
      let r;
      try {
        r = await read(req.body);
      } catch (err) {
        if (err instanceof AppError) throw err;
        req.log.error(`读清单失败：${errMessage(err)}`);
        throw new AppError(500, '这份清单没有读出来，请换成电子版的 PDF，或者自己填写');
      }
      if (!r.items.length) throw badRequest('没有找到材料表格。表头要有"名称"和"数量"（或"采购量"），也可以自己填写');
      // 以前手动对应过的，还用上次的
      const old = await currentList(db, idParam(req));
      const known = new Map((old ? await listItems(db, old.id) : []).map((i) => [`${materialKey(i.name)}|${materialKey(i.spec)}`, i.material_id]));
      const items = [];
      for (const i of r.items) {
        const id = known.get(`${materialKey(i.name)}|${materialKey(i.spec)}`);
        const m = id ? await db.selectFrom('materials').select(['id', 'name', 'spec', 'stock_unit']).where('id', '=', id).executeTakeFirst() : null;
        const match = m ? { id: m.id, name: m.name, spec: m.spec, stockUnit: m.stock_unit } : await findMaterial(db, i.name, i.spec);
        items.push({ ...i, match: match && { id: match.id, name: match.name, spec: match.spec, stockUnit: match.stockUnit } });
      }
      return { source: r.source, truncated: r.truncated, items };
    });

    sub.post('/:id/list/file', { bodyLimit: MAX_FILE }, async (req) => {
      const auth = requireUser(req);
      const id = idParam(req);
      storageOrFail(storage);
      await db.transaction().execute((trx) => lockProject(trx, id));
      const fileId = await saveAttachment(db, storage, req, { type: LIST_FILE, id, userId: auth.userId });
      await writeLog(db, { targetType: 'project', targetId: id, action: 'add_list_file', operatorId: auth.userId, detail: { attachmentId: fileId }, ip: req.ip });
      return { id: fileId };
    });
  });
}
