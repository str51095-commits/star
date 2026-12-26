// 建表和设置数据库账号权限。部署和升级时用数据库管理员（root）账号运行一次：
//   node dist/db/migrate.js
// 程序平时用的 app 账号没有删除权限，操作记录表只能新增、不能修改。

import { Migrator, type Migration, type MigrationProvider } from 'kysely/migration';
import mysql from 'mysql2/promise';
import { createDb, MYSQL_TLS } from './index.js';
import * as m0001 from './migrations/0001_login_permissions.js';
import * as m0002 from './migrations/0002_materials_suppliers.js';
import * as m0003 from './migrations/0003_void_import.js';
import * as m0004 from './migrations/0004_orders.js';
import * as m0005 from './migrations/0005_notify.js';
import * as m0006 from './migrations/0006_payments.js';
import * as m0007 from './migrations/0007_discount.js';
import * as m0008 from './migrations/0008_receiving.js';
import * as m0009 from './migrations/0009_stock.js';
import * as m0010 from './migrations/0010_reserved.js';
import * as m0011 from './migrations/0011_expenses.js';
import * as m0012 from './migrations/0012_project_lists.js';

const MIGRATIONS: Record<string, Migration> = {
  '0001_login_permissions': m0001,
  '0002_materials_suppliers': m0002,
  '0003_void_import': m0003,
  '0004_orders': m0004,
  '0005_notify': m0005,
  '0006_payments': m0006,
  '0007_discount': m0007,
  '0008_receiving': m0008,
  '0009_stock': m0009,
  '0010_reserved': m0010,
  '0011_expenses': m0011,
  '0012_project_lists': m0012,
};

/** 只能新增、不能修改的表 */
const APPEND_ONLY_TABLES = new Set(['operation_logs', 'order_approvals', 'delivery_items', 'supplier_ratings', 'stock_docs', 'stock_doc_items', 'stock_ledger', 'project_list_items']);
/** 程序只需要读的表 */
const READ_ONLY_TABLES = new Set(['kysely_migration', 'kysely_migration_lock']);

class StaticProvider implements MigrationProvider {
  async getMigrations() {
    return MIGRATIONS;
  }
}

export interface MigrateOptions {
  host: string;
  port: number;
  database: string;
  rootPassword: string;
  appUser: string;
  appPassword: string;
  backupUser?: string;
  backupPassword?: string;
  log?: (msg: string) => void;
}

function ident(name: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`名称不合法：${name}`);
  return '`' + name + '`';
}

export async function migrate(opts: MigrateOptions): Promise<void> {
  const log = opts.log ?? ((m: string) => console.log(m));
  if (!opts.rootPassword) throw new Error('缺少数据库管理员密码（MYSQL_ROOT_PASSWORD）');
  if (!opts.appPassword) throw new Error('缺少程序数据库账号密码（DB_APP_PASSWORD）');

  const db = createDb(
    { host: opts.host, port: opts.port, user: 'root', password: opts.rootPassword, database: opts.database },
    { connectionLimit: 2 },
  );
  try {
    const migrator = new Migrator({ db, provider: new StaticProvider() });
    const { error, results } = await migrator.migrateToLatest();
    for (const r of results ?? []) {
      log(`${r.status === 'Success' ? '✓' : '✗'} 数据库更新 ${r.migrationName}`);
    }
    if (error) throw error;
    if (!results?.length) log('数据库表已经是最新的');
  } finally {
    await db.destroy();
  }

  const conn = await mysql.createConnection({
    host: opts.host,
    port: opts.port,
    user: 'root',
    password: opts.rootPassword,
    database: opts.database,
    ssl: MYSQL_TLS,
  });
  try {
    const dbName = ident(opts.database);
    const users: Array<[string, string]> = [[opts.appUser, opts.appPassword]];
    if (opts.backupUser && opts.backupPassword) {
      users.push([opts.backupUser, opts.backupPassword]);
    }
    for (const [user, password] of users) {
      const account = `${conn.escape(user)}@'%'`;
      await conn.query(`CREATE USER IF NOT EXISTS ${account} IDENTIFIED BY ${conn.escape(password)}`);
      await conn.query(`ALTER USER ${account} IDENTIFIED BY ${conn.escape(password)}`);
      await conn.query(`REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${account}`);
    }

    // 程序账号：按表授权，没有任何表有删除权限
    const [rows] = await conn.query(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
      [opts.database],
    );
    const appAccount = `${conn.escape(opts.appUser)}@'%'`;
    for (const { t } of rows as Array<{ t: string }>) {
      let privs = 'SELECT, INSERT, UPDATE';
      if (APPEND_ONLY_TABLES.has(t)) privs = 'SELECT, INSERT';
      if (READ_ONLY_TABLES.has(t)) privs = 'SELECT';
      await conn.query(`GRANT ${privs} ON ${dbName}.${ident(t)} TO ${appAccount}`);
    }
    log(`✓ 程序数据库账号权限已设置（${(rows as unknown[]).length} 张表，均无删除权限）`);

    if (opts.backupUser && opts.backupPassword) {
      const backupAccount = `${conn.escape(opts.backupUser)}@'%'`;
      await conn.query(`GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES ON ${dbName}.* TO ${backupAccount}`);
      log('✓ 备份账号权限已设置（只读）');
    }
  } finally {
    await conn.end();
  }
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const env = process.env;
  migrate({
    host: env.DB_HOST ?? 'mysql',
    port: Number(env.DB_PORT ?? 3306),
    database: env.DB_NAME ?? 'procurement',
    rootPassword: env.MYSQL_ROOT_PASSWORD ?? '',
    appUser: env.DB_USER ?? 'app',
    appPassword: env.DB_APP_PASSWORD ?? '',
    backupUser: env.DB_BACKUP_USER ?? 'backup',
    backupPassword: env.DB_BACKUP_PASSWORD ?? '',
  })
    .then(() => {
      console.log('✓ 数据库准备完成');
      process.exit(0);
    })
    .catch((err) => {
      console.error('✗ 数据库准备失败：', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
