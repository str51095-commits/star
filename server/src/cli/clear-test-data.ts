// 正式使用前，清空测试时录的单据和库存。只能做一次，做过以后再运行会拒绝。
//   sudo bash deploy/clear-test-data.sh         只看，不改动
//   sudo bash deploy/clear-test-data.sh --yes   先备份，再清空
// 程序平时用的数据库账号没有删除权限，所以这里用数据库管理员（root）账号。
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise';
import { MYSQL_TLS } from '../db/index.js';

/** 清空的表。先删引用别人的，后删被引用的，外键检查一直开着，漏了哪张会直接报错退回 */
const CLEAR: Array<[table: string, label: string]> = [
  ['notify_attempts', ''],
  ['notify_messages', '微信推送记录'],
  ['recognition_jobs', ''],
  ['warranties', ''],
  ['stock_ledger', '库存流水'],
  ['stock_doc_items', ''],
  ['stock_docs', '出入库单'],
  ['stock_request_items', ''],
  ['stock_requests', '领用、退库单'],
  ['stocktake_items', ''],
  ['stocktakes', '盘点单'],
  ['stock', '有库存数量的物资'],
  ['supplier_ratings', '供应商评分'],
  ['order_exceptions', '到货异常'],
  ['refunds', '退款登记'],
  ['delivery_items', ''],
  ['deliveries', '到货验收'],
  ['payments', '付款登记'],
  ['supplier_bank_accounts', '测试时填的收款账户'],
  ['order_approvals', '审批记录'],
  ['purchase_order_items', ''],
  ['purchase_orders', '采购单（含草稿）'],
  ['expense_payments', ''],
  ['expenses', '费用申请（预支、垫付、应酬）'],
  ['project_list_items', ''],
  ['project_lists', '项目用料清单'],
  ['user_prefs', ''],
];
/** 一条都不动的表 */
const KEEP: Array<[table: string, label: string]> = [
  ['users', '员工账号'],
  ['user_roles', ''],
  ['sessions', ''],
  ['invite_codes', ''],
  ['suppliers', '供应商'],
  ['supplier_qualifications', ''],
  ['materials', '物资'],
  ['material_aliases', ''],
  ['imported_prices', '导入的历史价格'],
  ['import_batches', ''],
  ['warehouses', ''],
  ['settings', ''],
  ['system_alerts', ''],
  ['backup_runs', ''],
  // 单号接着往下编，不从头来：微信里测试时的旧链接不会点开一张新单
  ['doc_sequences', ''],
  ['approval_delegations', ''],
  ['kit_templates', ''],
  ['kit_template_items', ''],
  ['kysely_migration', ''],
  ['kysely_migration_lock', ''],
];
/** 这几张表只清一部分 */
const PARTIAL: Array<[table: string, where: string]> = [
  // 供应商的资质文件留着
  [
    'attachments',
    `owner_type IN (${['order_contract', 'order_invoice', 'payment_receipt', 'delivery_photo', 'refund_receipt', 'expense_file', 'expense_receipt', 'project_list'].flatMap((t) => [`'${t}'`, `'${t}_new'`]).join(', ')})`,
  ],
  // 员工、供应商、物资自己的操作记录留着
  ['operation_logs', `target_type IN ('order', 'expense', 'stock_request', 'stocktake', 'project')`],
  // "仓库备货"是系统固定要用的，不能删
  ['projects', 'is_stock = 0'],
];
const DONE_KEY = 'test_data_cleared_at';

const one = async (c: Connection, sql: string): Promise<number> => Number((await c.query<RowDataPacket[]>(sql))[0][0]!.n);
const count = (c: Connection, table: string, where = '1 = 1') => one(c, `SELECT COUNT(*) AS n FROM \`${table}\` WHERE ${where}`);

export interface ClearOptions {
  host: string;
  port: number;
  database: string;
  rootPassword: string;
  /** false 时只看，不改动 */
  run: boolean;
  log?: (msg: string) => void;
}

export async function clearTestData(o: ClearOptions): Promise<void> {
  const log = o.log ?? ((m: string) => console.log(m));
  const c = await mysql.createConnection({ host: o.host, port: o.port, user: 'root', password: o.rootPassword, database: o.database, ssl: MYSQL_TLS, charset: 'utf8mb4' });
  try {
    const [done] = await c.query<RowDataPacket[]>('SELECT v FROM settings WHERE k = ?', [DONE_KEY]);
    if (done.length) throw new Error(`${done[0]!.v} 已经清空过一次。正式使用以后的单据不能删除，所以这个命令不能再用。`);

    // 以后加了新表、这里没写怎么处理的，宁可不做
    const known = new Set([...CLEAR, ...KEEP, ...PARTIAL].map(([t]) => t));
    const [tables] = await c.query<RowDataPacket[]>('SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [o.database]);
    const unknown = tables.map((r) => String(r.t)).filter((t) => !known.has(t));
    if (unknown.length || tables.length !== known.size) throw new Error(`数据库的表和这个命令对不上（${unknown.join('、') || '少了表'}），请把这句话发给我`);

    const show = async (list: Array<[string, string]>) => {
      for (const [t, label] of list) if (label) log(`  ${label}：${await count(c, t)}`);
    };
    log(o.run ? '清空以前：' : '会清空：');
    await show(CLEAR);
    log(`  上面这些单据的附件记录：${await count(c, ...PARTIAL[0]!)}`);
    log(`  项目：${await count(c, ...PARTIAL[2]!)}`);
    log('会保留：');
    await show(KEEP);
    log('  系统固定的"仓库备货"');

    if (!o.run) {
      const [recent] = await c.query<RowDataPacket[]>(
        `SELECT o.order_no, o.summary, u.name FROM purchase_orders o JOIN users u ON u.id = o.created_by
         WHERE o.deleted_at IS NULL AND o.order_no IS NOT NULL ORDER BY o.id DESC LIMIT 10`,
      );
      if (recent.length) {
        log('最近的采购单（看看有没有真实的单，有的话先别清）：');
        for (const r of recent) log(`  ${r.order_no}  ${r.name}  ${r.summary ?? ''}`);
      }
      log('✓ 只是看一下，什么都没有改');
      return;
    }

    const kept = async () => Object.fromEntries(await Promise.all(KEEP.map(async ([t]) => [t, await count(c, t)] as const)));
    const before = await kept();
    const removed: Record<string, number> = {};
    await c.beginTransaction();
    try {
      // 冲销单指向原来那张，先断开才能删
      await c.query('UPDATE stock_docs SET reversal_of = NULL WHERE reversal_of IS NOT NULL');
      for (const [t, where] of [...CLEAR.map(([t]) => [t, '1 = 1'] as const), ...PARTIAL]) {
        const [r] = await c.query<mysql.ResultSetHeader>(`DELETE FROM \`${t}\` WHERE ${where}`);
        removed[t] = r.affectedRows;
      }
      const after = await kept();
      if ((await count(c, 'projects')) !== 1) throw new Error('"仓库备货"不见了');
      for (const [t] of KEEP) if (after[t] !== before[t]) throw new Error(`要保留的 ${t} 数量变了`);
      await c.query('INSERT INTO operation_logs (target_type, target_id, action, detail) VALUES (?, ?, ?, ?)', ['system', '0', 'clear_test_data', JSON.stringify(removed)]);
      await c.query("INSERT INTO settings (k, v) VALUES (?, DATE_FORMAT(CONVERT_TZ(NOW(), '+00:00', '+08:00'), '%Y-%m-%d %H:%i'))", [DONE_KEY]);
      await c.commit();
    } catch (err) {
      await c.rollback();
      throw err;
    }
    log('✓ 测试数据已清空');
  } finally {
    await c.end();
  }
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const env = process.env;
  clearTestData({
    host: env.DB_HOST ?? 'mysql',
    port: Number(env.DB_PORT ?? 3306),
    database: env.DB_NAME ?? 'procurement',
    rootPassword: env.MYSQL_ROOT_PASSWORD ?? '',
    run: process.argv.includes('--yes'),
  }).then(
    () => process.exit(0),
    (err) => {
      console.error(`✗ 没有清空：${err instanceof Error ? err.message : err}`);
      process.exit(1);
    },
  );
}
