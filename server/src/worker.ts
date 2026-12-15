// 后台任务进程：上传备份、检查 HTTPS 证书。以后的推送排队、催办、到货超期提醒也放在这里。
import { loadConfig } from './config.js';
import { createDb } from './db/index.js';
import { raiseAlert, resolveAlert } from './lib/alerts.js';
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

every(10 * 60 * 1000, 30 * 1000, '备份上传', backupTask);
every(60 * 60 * 1000, 60 * 1000, '证书检查', certTask);
log('后台任务已启动');

const shutdown = async () => {
  await db.destroy();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
