import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import COS from 'cos-nodejs-sdk-v5';
import { cosConfigured, type CosConfig } from '../config.js';
import type { DB } from '../db/index.js';
import { raiseAlert, resolveAlert } from '../lib/alerts.js';
import { getSetting } from '../lib/settings.js';

/** 备份文件名：procurement-20261215-030000.sql.gz（北京时间） */
export const BACKUP_FILE_RE = /^procurement-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.sql\.gz$/;
export const STALE_HOURS = 26;
const MAX_ATTEMPTS = 5;

export interface Uploader {
  upload(key: string, filePath: string): Promise<void>;
}

export function cosUploader(cos: CosConfig): Uploader | null {
  if (!cosConfigured(cos, 'backup')) return null;
  const client = new COS({ SecretId: cos.secretId, SecretKey: cos.secretKey });
  return {
    async upload(key, filePath) {
      // 和服务器同一地域时，默认域名会自动走腾讯云内网
      await client.uploadFile({
        Bucket: cos.backupBucket,
        Region: cos.region,
        Key: key,
        FilePath: filePath,
        SliceSize: 1024 * 1024 * 20,
      });
    },
  };
}

/** 2026-12-16 03:00 这样的北京时间 */
export function beijingTime(d: Date): string {
  return new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
}

export function backupFileTime(name: string): Date | null {
  const m = BACKUP_FILE_RE.exec(name);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  // 文件名是北京时间（UTC+8）
  return new Date(Date.UTC(+y, +mo - 1, +d, +h - 8, +mi, +s));
}

export interface SyncResult {
  files: number;
  uploaded: string[];
  failed: string[];
  stale: boolean;
}

/** 把新的备份文件上传到 COS，并根据情况提醒管理员（E3）。 */
export async function syncBackups(
  db: DB,
  backupDir: string,
  uploader: Uploader | null,
  now: Date = new Date(),
): Promise<SyncResult> {
  let names: string[] = [];
  try {
    names = (await readdir(backupDir)).filter((n) => BACKUP_FILE_RE.test(n)).sort();
  } catch {
    names = [];
  }
  const existing = names.length
    ? await db.selectFrom('backup_runs').selectAll().where('file_name', 'in', names).execute()
    : [];
  const byName = new Map(existing.map((r) => [r.file_name, r]));
  const result: SyncResult = { files: names.length, uploaded: [], failed: [], stale: false };
  let lastError = '';

  for (const name of names) {
    const run = byName.get(name);
    if (run?.status === 'uploaded') continue;
    if (run && run.status === 'failed' && run.attempts >= MAX_ATTEMPTS) continue;
    const filePath = path.join(backupDir, name);
    const st = await stat(filePath);
    const fileTime = backupFileTime(name) ?? st.mtime;
    if (!uploader) {
      if (!run) {
        await db
          .insertInto('backup_runs')
          .values({ file_name: name, file_size: st.size, file_time: fileTime, status: 'local_only' })
          .execute();
      }
      continue;
    }
    const key = `mysql/${name}`;
    try {
      await uploader.upload(key, filePath);
      const values = { status: 'uploaded' as const, cos_key: key, error: null, uploaded_at: new Date(), file_size: st.size };
      if (run) {
        await db.updateTable('backup_runs').set({ ...values, attempts: run.attempts + 1 }).where('id', '=', run.id).execute();
      } else {
        await db.insertInto('backup_runs').values({ ...values, file_name: name, file_time: fileTime, attempts: 1 }).execute();
      }
      result.uploaded.push(name);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err);
      const values = { status: 'failed' as const, error: lastError.slice(0, 500), file_size: st.size };
      if (run) {
        await db.updateTable('backup_runs').set({ ...values, attempts: run.attempts + 1 }).where('id', '=', run.id).execute();
      } else {
        await db.insertInto('backup_runs').values({ ...values, file_name: name, file_time: fileTime, attempts: 1 }).execute();
      }
      result.failed.push(name);
    }
  }

  // —— 提醒管理员 ——
  const latestName = names[names.length - 1];
  const latestTime = latestName ? backupFileTime(latestName) : null;
  const installedAt = new Date(await getSetting(db, 'installed_at', now.toISOString()));
  const ageHours = (now.getTime() - (latestTime ?? installedAt).getTime()) / 3600000;
  result.stale = ageHours > STALE_HOURS;
  if (result.stale) {
    await raiseAlert(db, {
      type: 'backup',
      key: 'backup_stale',
      title: `数据库已经超过 ${STALE_HOURS} 小时没有备份`,
      detail: latestTime
        ? `最近一次备份是北京时间 ${beijingTime(latestTime)}。请按部署指南检查 backup 服务。`
        : '还没有任何备份。请按部署指南检查 backup 服务。',
    });
  } else {
    await resolveAlert(db, 'backup_stale');
  }

  if (!uploader) {
    await raiseAlert(db, {
      type: 'backup',
      key: 'backup_no_cos',
      title: '备份只存在服务器上，没有上传到腾讯云 COS',
      detail: '服务器坏了备份也会一起丢失。请按部署指南配置 COS 存储桶和密钥。',
    });
  } else {
    await resolveAlert(db, 'backup_no_cos');
  }

  if (latestName && uploader) {
    const latestRun = await db.selectFrom('backup_runs').select(['status', 'error']).where('file_name', '=', latestName).executeTakeFirst();
    if (latestRun?.status === 'failed') {
      await raiseAlert(db, {
        type: 'backup',
        key: 'backup_upload_failed',
        title: '最近一次备份上传到 COS 失败',
        detail: `失败原因：${latestRun.error ?? lastError}`,
      });
    } else if (latestRun?.status === 'uploaded') {
      await resolveAlert(db, 'backup_upload_failed');
    }
  }
  return result;
}
