import { existsSync } from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { adminAlertRoutes } from './admin/alerts.js';
import { adminInviteRoutes } from './admin/invites.js';
import { adminUserRoutes } from './admin/users.js';
import { authRoutes } from './auth/routes.js';
import { loadAuth, SESSION_COOKIE } from './auth/session.js';
import type { Config } from './config.js';
import { contractRoutes } from './contracts/routes.js';
import { readInChild, readListInChild, type ContractReader, type ListReader } from './contracts/run.js';
import type { DB } from './db/index.js';
import { attachmentRoutes } from './files/attachments.js';
import { cosStorage, type FileStorage } from './files/storage.js';
import { importRoutes } from './imports/routes.js';
import { AppError } from './lib/errors.js';
import { materialRoutes } from './materials/routes.js';
import { orderRoutes } from './orders/routes.js';
import { notifyCallbackRoutes, pushAdminRoutes } from './notify/routes.js';
import { SecretBox } from './lib/secretbox.js';
import { paymentRoutes } from './payments/routes.js';
import { receivingRoutes } from './receiving/routes.js';
import { projectRoutes } from './projects/routes.js';
import { expenseRoutes } from './expenses/routes.js';
import { statsRoutes } from './stats/routes.js';
import { stockRoutes } from './stock/routes.js';
import { supplierRoutes } from './suppliers/routes.js';
import { systemRoutes } from './system/routes.js';

/** 推送平台发完消息后来通知结果的地址。没有登录，靠网址里的随机码认。 */
const CALLBACK_PREFIX = '/api/notify/callback';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface BuildOptions {
  config: Config;
  db: DB;
  logger?: boolean;
  /** 附件存放处；不传就按配置用腾讯云 COS，测试时用内存代替 */
  storage?: FileStorage | null;
  /** 读合同的办法；测试时可以换掉 */
  readContract?: ContractReader;
  readList?: ListReader;
}

export async function buildApp({ config, db, logger = false, storage = cosStorage(config.cos), readContract = readInChild, readList = readListInChild }: BuildOptions): Promise<FastifyInstance> {
  const box = new SecretBox(config.dataEncryptionKey);
  const app = Fastify({
    logger: logger ? { level: 'info' } : false,
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
  });

  await app.register(cookie);
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: () => ({ statusCode: 429, error: '操作太频繁，请过一会儿再试' }),
  });

  app.decorateRequest('auth', null);

  // 防止别的网站冒用登录状态提交操作：所有修改类请求必须带上自定义请求头，且来源必须是本站
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/api/') || SAFE_METHODS.has(req.method) || req.url.startsWith(`${CALLBACK_PREFIX}/`)) return;
    if (req.headers['x-requested-with'] !== 'xh') {
      throw new AppError(403, '请求来源不正确，请刷新页面后重试');
    }
    const origin = req.headers.origin;
    if (origin) {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = '';
      }
      if (originHost !== req.headers.host) throw new AppError(403, '请求来源不正确，请刷新页面后重试');
    }
  });

  // 识别登录的人
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/api/')) return;
    req.auth = await loadAuth(db, req.cookies[SESSION_COOKIE]);
  });

  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: err.message, ...err.data });
    }
    const e = err as { statusCode?: number; error?: string; code?: string };
    if (e.statusCode === 429) {
      return reply.status(429).send({ error: '操作太频繁，请过一会儿再试' });
    }
    if (e.statusCode === 413) {
      return reply.status(413).send({ error: '文件太大，最多 20MB' });
    }
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: '提交的内容格式不对，请刷新页面后重试' });
    }
    req.log.error(err);
    return reply.status(500).send({ error: '服务器出了点问题，请稍后再试' });
  });

  await app.register(authRoutes, { prefix: '/api/auth', db, config });
  await app.register(adminUserRoutes, { prefix: '/api/admin/users', db });
  await app.register(adminInviteRoutes, { prefix: '/api/admin/invites', db });
  await app.register(adminAlertRoutes, { prefix: '/api/admin/alerts', db });
  await app.register(materialRoutes, { prefix: '/api/materials', db });
  await app.register(supplierRoutes, { prefix: '/api/suppliers', db, storage, box });
  await app.register(projectRoutes, { prefix: '/api/projects', db, storage, read: readList });
  await app.register(orderRoutes, { prefix: '/api/orders', db, storage, box });
  await app.register(paymentRoutes, { prefix: '/api/orders', db, storage, box });
  await app.register(receivingRoutes, { prefix: '/api/orders', db, storage });
  await app.register(stockRoutes, { prefix: '/api/stock', db });
  await app.register(expenseRoutes, { prefix: '/api/expenses', db, storage });
  await app.register(statsRoutes, { prefix: '/api/stats', db });
  await app.register(attachmentRoutes, { prefix: '/api/attachments', db, storage });
  await app.register(contractRoutes, { prefix: '/api/contracts', db, read: readContract });
  await app.register(importRoutes, { prefix: '/api/imports', db });
  await app.register(notifyCallbackRoutes, { prefix: CALLBACK_PREFIX, db });
  await app.register(pushAdminRoutes, { prefix: '/api/admin/push', db });
  await app.register(systemRoutes, { prefix: '/api', db, config });

  const indexFile = config.staticDir ? path.join(config.staticDir, 'index.html') : '';
  if (config.staticDir && existsSync(indexFile)) {
    await app.register(fastifyStatic, {
      root: config.staticDir,
      wildcard: false,
      // 带指纹的文件长期缓存；index.html 等每次都检查更新
      setHeaders(reply, filePath) {
        if (/[\\/]assets[\\/]/.test(filePath)) reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        else reply.header('Cache-Control', 'no-cache');
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || !config.staticDir || !['GET', 'HEAD'].includes(req.method)) {
      return reply.status(404).send({ error: '找不到这个页面' });
    }
    // 找不到的脚本、图片等文件直接说没有，不要拿网页顶替（否则旧页面会白屏）
    const pathname = req.url.split('?')[0] ?? '';
    if (pathname.startsWith('/assets/') || /\.[a-z0-9]{1,8}$/i.test(pathname)) {
      return reply.status(404).type('text/plain; charset=utf-8').send('找不到这个文件');
    }
    // 前端页面由浏览器里的路由处理，一律返回 index.html
    reply.header('Cache-Control', 'no-cache');
    return reply.sendFile('index.html');
  });

  return app;
}
