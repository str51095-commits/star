import { CompiledQuery, Kysely, MysqlDialect } from 'kysely';
import { createPool } from 'mysql2';
import type { DbConfig } from '../config.js';
import type { Database } from './schema.js';

export type DB = Kysely<Database>;

/**
 * 连 MySQL 用加密连接。MySQL 8.4 默认的登录方式要求加密连接；
 * 数据库只在 Docker 内部网络里，证书是 MySQL 自动生成的，所以不校验证书。
 */
export const MYSQL_TLS = { rejectUnauthorized: false } as const;

/**
 * 连接数据库。所有时间一律按 UTC 存，显示时再换成北京时间。
 */
export function createDb(cfg: DbConfig, opts: { connectionLimit?: number; multipleStatements?: boolean } = {}): DB {
  const pool = createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database || undefined,
    charset: 'utf8mb4',
    timezone: 'Z',
    // 只有日期没有时间的字段（如采购日期、到期日）原样返回 "2026-12-25"，不做时区换算
    dateStrings: ['DATE'],
    connectionLimit: opts.connectionLimit ?? 10,
    supportBigNumbers: true,
    multipleStatements: opts.multipleStatements ?? false,
    enableKeepAlive: true,
    ssl: MYSQL_TLS,
  });
  return new Kysely<Database>({
    dialect: new MysqlDialect({
      pool,
      onCreateConnection: async (conn) => {
        await conn.executeQuery(CompiledQuery.raw("SET time_zone = '+00:00'"));
      },
    }),
  });
}
