import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import mysql from 'mysql2/promise';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createDb, MYSQL_TLS, type DB } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import type { FileStorage } from '../src/files/storage.js';
import { hashPassword } from '../src/lib/password.js';
import type { Role } from '../src/db/schema.js';

/** 几组测试同时跑时，每组用自己的库和账号，互不影响：TEST_DB_SUFFIX=_1 */
const SUFFIX = process.env.TEST_DB_SUFFIX ?? '';

export const MYSQL = {
  host: process.env.TEST_DB_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT ?? 33306),
  rootPassword: process.env.TEST_DB_ROOT_PASSWORD ?? 'rootpw_test1',
  database: `procurement_test${SUFFIX}`,
};

export interface Ctx {
  app: FastifyInstance;
  db: DB;
  config: Config;
  close: () => Promise<void>;
}

export async function resetDatabase(): Promise<void> {
  const conn = await mysql.createConnection({ host: MYSQL.host, port: MYSQL.port, user: 'root', password: MYSQL.rootPassword, ssl: MYSQL_TLS });
  await conn.query(`DROP DATABASE IF EXISTS ${MYSQL.database}`);
  await conn.query(`CREATE DATABASE ${MYSQL.database} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await conn.end();
  await migrate({
    host: MYSQL.host,
    port: MYSQL.port,
    database: MYSQL.database,
    rootPassword: MYSQL.rootPassword,
    appUser: `app_test${SUFFIX}`,
    appPassword: 'apppw_test1',
    backupUser: `backup_test${SUFFIX}`,
    backupPassword: 'backuppw_test1',
    log: () => {},
  });
}

export async function setup(overrides: Partial<Config> = {}, storage: FileStorage | null = null): Promise<Ctx> {
  await resetDatabase();
  const base = loadConfig({} as NodeJS.ProcessEnv);
  const config: Config = {
    ...base,
    db: { host: MYSQL.host, port: MYSQL.port, user: `app_test${SUFFIX}`, password: 'apppw_test1', database: MYSQL.database },
    cookieSecure: false,
    trustProxy: false,
    staticDir: '',
    ...overrides,
  };
  const db = createDb(config.db);
  const app = await buildApp({ config, db, storage });
  return {
    app,
    db,
    config,
    close: async () => {
      await app.close();
      await db.destroy();
    },
  };
}

export async function createUser(
  db: DB,
  u: { name?: string; phone: string; password?: string; roles?: Role[]; status?: 'active' | 'pending' | 'disabled' },
): Promise<number> {
  const r = await db
    .insertInto('users')
    .values({
      name: u.name ?? '测试员工',
      phone: u.phone,
      password_hash: await hashPassword(u.password ?? 'abc12345'),
      status: u.status ?? 'active',
    })
    .executeTakeFirstOrThrow();
  const id = Number(r.insertId);
  for (const role of u.roles ?? []) {
    await db.insertInto('user_roles').values({ user_id: id, role }).execute();
  }
  return id;
}

/** 简单的浏览器：记住 Cookie，自动带上防跨站请求头 */
export class Client {
  cookie = '';
  /** ip：登录次数按地址限制，登录多的测试换一个地址 */
  constructor(private app: FastifyInstance, private ip = '127.0.0.1') {}

  private store(res: LightMyRequestResponse) {
    const set = res.headers['set-cookie'];
    const list = Array.isArray(set) ? set : set ? [set] : [];
    for (const c of list) {
      const [pair] = c.split(';');
      const [name, value] = pair.split('=');
      if (name === 'xh_sid') this.cookie = value ? `xh_sid=${value}` : '';
    }
  }

  async get(url: string) {
    const res = await this.app.inject({ method: 'GET', url, remoteAddress: this.ip, headers: this.cookie ? { cookie: this.cookie } : {} });
    this.store(res);
    return res;
  }

  async send(method: 'POST' | 'PUT', url: string, body: unknown = {}, headers: Record<string, string> = {}) {
    const res = await this.app.inject({
      method,
      url,
      remoteAddress: this.ip,
      payload: body as object,
      headers: { 'x-requested-with': 'xh', ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
    });
    this.store(res);
    return res;
  }

  /** 直接传一个文件 */
  upload(url: string, file: Buffer) {
    return this.send('POST', url, file, { 'content-type': 'application/octet-stream' });
  }

  post(url: string, body: unknown = {}, headers: Record<string, string> = {}) {
    return this.send('POST', url, body, headers);
  }

  put(url: string, body: unknown = {}) {
    return this.send('PUT', url, body);
  }

  async login(phone: string, password = 'abc12345') {
    const res = await this.post('/api/auth/login', { phone, password });
    if (res.statusCode !== 200) throw new Error(`login failed ${res.statusCode} ${res.body}`);
    return res;
  }
}
