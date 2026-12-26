// 后台任务进程：发微信推送、催办、到货超期和发票提醒、上传备份、检查 HTTPS 证书。
import { loadConfig } from './config.js';
import { createDb } from './db/index.js';
import { raiseAlert, resolveAlert } from './lib/alerts.js';
import { setSetting } from './lib/settings.js';
import { pushplusChannel } from './notify/channel.js';
import { dispatchOne, WORKER_KEY } from './notify/dispatcher.js';
import { enqueueInvoiceReminders, enqueueOverdue, enqueueReminders } from './notify/messages.js';
import { cosUploader, syncBackups } from './system/backup.js';
import { readCertInfo } from './system/cert.js';

const config = loadConfig();
const db = createDb(config.db, { connectionLimit: 3 });
const startedAt = Date.now();
const log = (msg: string) => console.log(`[${new Date().toISOString()}] ${msg}`);

async function backupTask() {
  const r = await syncBackups(db, config.backupDir, cosUploader(config.cos));
  if (r.uploaded.length) log(`备份已上传到 COS：${r.uploaded.join(', ')}`);
  if (r.failed.length) log(`备份上传失败：${r.failed.join(', ')}`);
}

async function certTask() {
  const c = await readCertInfo(config.certFile);
  if (!c.exists) {
    // 刚启动时证书可能还在申请，半小时后还没有才提醒
    if (Date.now() - startedAt > 30 * 60 * 1000) {
      await raiseAlert(db, {
        type: 'cert',
        key: 'cert_missing',
        title: 'HTTPS 证书还没有申请成功',
        detail: '请按部署指南查看 cert 服务的日志。',
      });
    }
    return;
  }
  await resolveAlert(db, 'cert_missing');
  if (c.daysLeft !== null && c.daysLeft < 2) {
    await raiseAlert(db, {
      type: 'cert',
      key: 'cert_expiring',
      title: `HTTPS 证书还有 ${c.daysLeft} 天过期，自动续期可能失败了`,
      detail: '请按部署指南查看 cert 服务的日志。',
    });
  } else {
    await resolveAlert(db, 'cert_expiring');
  }
}

function every(ms: number, firstDelay: number, name: string, fn: () => Promise<void>) {
  const run = () =>
    fn().catch((err) => log(`${name} 出错：${err instanceof Error ? err.message : String(err)}`));
  setTimeout(() => {
    void run();
    setInterval(run, ms);
  }, firstDelay);
}

const channel = config.pushplusToken && config.publicUrl ? pushplusChannel(config.pushplusUrl, config.pushplusToken) : null;

/** 每 3 秒看一次队列，一次只发一条，发完再看下一条 */
async function pushLoop() {
  for (;;) {
    try {
      while (await dispatchOne(db, { channel, publicUrl: config.publicUrl }));
    } catch (err) {
      log(`微信推送出错：${err instanceof Error ? err.message : String(err)}`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function pushMinuteTask() {
  // 告诉接口进程：后台任务还在，推送设置好了没有（令牌本身不写进数据库）
  await setSetting(db, WORKER_KEY, JSON.stringify({ configured: channel !== null, at: new Date().toISOString() }));
  if (!channel) return;
  await enqueueReminders(db);
  await enqueueOverdue(db);
  await enqueueInvoiceReminders(db);
}

void pushLoop();
every(60 * 1000, 0, '催办检查', pushMinuteTask);
every(10 * 60 * 1000, 30 * 1000, '备份上传', backupTask);
every(60 * 60 * 1000, 60 * 1000, '证书检查', certTask);
log('后台任务已启动');

const shutdown = async () => {
  await db.destroy();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
