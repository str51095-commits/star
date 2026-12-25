// 读取环境变量。所有密码、密钥只来自服务器上的 .env 文件，代码里没有任何真实值。

export interface DbConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export interface CosConfig {
  secretId: string;
  secretKey: string;
  region: string;
  backupBucket: string;
  filesBucket: string;
}

export interface Config {
  host: string;
  port: number;
  db: DbConfig;
  /** 登录 Cookie 是否只在 HTTPS 下发送。正式环境必须为 true。 */
  cookieSecure: boolean;
  /** 是否信任 nginx 传来的真实 IP。正式环境为 true。 */
  trustProxy: boolean;
  /** 前端打包后的文件目录；为空表示不提供网页（测试时）。 */
  staticDir: string;
  /** 数据库每天的备份文件所在目录（只读）。 */
  backupDir: string;
  /** HTTPS 证书文件，用于检查是否快过期。 */
  certFile: string;
  cos: CosConfig;
  /** 系统网址，如 https://1.2.3.4，推送里的链接和回调用 */
  publicUrl: string;
  /** PushPlus 消息令牌。只给后台任务进程，接口进程拿不到。 */
  pushplusToken: string;
  /** 发送接口地址；只有测试时才换 */
  pushplusUrl: string;
  /** 收款账号加密用的密钥（base64，32 字节）。第 5 个模块开始使用。 */
  dataEncryptionKey: string;
}

function str(env: NodeJS.ProcessEnv, key: string, fallback = ''): string {
  const v = env[key];
  return v === undefined || v === '' ? fallback : v.trim();
}

function bool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const v = env[key];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    host: str(env, 'HOST', '0.0.0.0'),
    port: Number(str(env, 'PORT', '3000')),
    db: {
      host: str(env, 'DB_HOST', '127.0.0.1'),
      port: Number(str(env, 'DB_PORT', '3306')),
      user: str(env, 'DB_USER', 'app'),
      password: str(env, 'DB_PASSWORD'),
      database: str(env, 'DB_NAME', 'procurement'),
    },
    cookieSecure: bool(env, 'COOKIE_SECURE', true),
    trustProxy: bool(env, 'TRUST_PROXY', true),
    staticDir: str(env, 'STATIC_DIR'),
    backupDir: str(env, 'BACKUP_DIR', '/backups'),
    certFile: str(env, 'CERT_FILE', '/certs/server.crt'),
    cos: {
      secretId: str(env, 'COS_SECRET_ID'),
      secretKey: str(env, 'COS_SECRET_KEY'),
      region: str(env, 'COS_REGION'),
      backupBucket: str(env, 'COS_BACKUP_BUCKET'),
      filesBucket: str(env, 'COS_FILES_BUCKET'),
    },
    publicUrl: str(env, 'PUBLIC_URL').replace(/\/+$/, ''),
    pushplusToken: str(env, 'PUSHPLUS_TOKEN'),
    pushplusUrl: str(env, 'PUSHPLUS_URL', 'https://www.pushplus.plus/send'),
    dataEncryptionKey: str(env, 'DATA_ENCRYPTION_KEY'),
  };
}

export function cosConfigured(cos: CosConfig, bucket: 'backup' | 'files'): boolean {
  const b = bucket === 'backup' ? cos.backupBucket : cos.filesBucket;
  return Boolean(cos.secretId && cos.secretKey && cos.region && b);
}
