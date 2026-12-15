import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backupFileTime, syncBackups, type Uploader } from '../src/system/backup.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

let ctx: Ctx;

beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.close();
});

function backupName(d: Date): string {
  // 文件名用北京时间
  const b = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `procurement-${b.getUTCFullYear()}${p(b.getUTCMonth() + 1)}${p(b.getUTCDate())}-${p(b.getUTCHours())}${p(b.getUTCMinutes())}${p(b.getUTCSeconds())}.sql.gz`;
}

async function openAlerts() {
  return (await ctx.db.selectFrom('system_alerts').select('dedupe_key').where('resolved_at', 'is', null).execute()).map(
    (a) => a.dedupe_key,
  );
}

describe('数据库备份上传和提醒', () => {
  it('文件名里的北京时间换算正确', () => {
    expect(backupFileTime('procurement-20261215-030000.sql.gz')?.toISOString()).toBe('2026-12-14T19:00:00.000Z');
    expect(backupFileTime('other.sql.gz')).toBeNull();
  });

  it('没配置 COS 时只记录本地备份，并提醒管理员', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'xh-bk-'));
    const name = backupName(new Date(Date.now() - 3600 * 1000));
    writeFileSync(path.join(dir, name), 'x');
    const r = await syncBackups(ctx.db, dir, null);
    expect(r.stale).toBe(false);
    const run = await ctx.db.selectFrom('backup_runs').selectAll().where('file_name', '=', name).executeTakeFirstOrThrow();
    expect(run.status).toBe('local_only');
    expect(await openAlerts()).toContain('backup_no_cos');
  });

  it('上传成功后提醒自动消失；失败时提醒管理员', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'xh-bk-'));
    const name = backupName(new Date(Date.now() - 1800 * 1000));
    writeFileSync(path.join(dir, name), 'backup-data');

    const failing: Uploader = { upload: async () => Promise.reject(new Error('AccessDenied')) };
    const r1 = await syncBackups(ctx.db, dir, failing);
    expect(r1.failed).toEqual([name]);
    expect(await openAlerts()).toContain('backup_upload_failed');
    expect(await openAlerts()).not.toContain('backup_no_cos');

    const uploaded: string[] = [];
    const ok: Uploader = { upload: async (key) => void uploaded.push(key) };
    const r2 = await syncBackups(ctx.db, dir, ok);
    expect(r2.uploaded).toEqual([name]);
    expect(uploaded).toEqual([`mysql/${name}`]);
    expect(await openAlerts()).not.toContain('backup_upload_failed');

    // 已上传的不会重复上传
    const r3 = await syncBackups(ctx.db, dir, ok);
    expect(r3.uploaded).toEqual([]);
  });

  it('超过 26 小时没有新备份就提醒（E3）', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'xh-bk-'));
    writeFileSync(path.join(dir, backupName(new Date(Date.now() - 30 * 3600 * 1000))), 'old');
    const ok: Uploader = { upload: async () => {} };
    const r = await syncBackups(ctx.db, dir, ok);
    expect(r.stale).toBe(true);
    expect(await openAlerts()).toContain('backup_stale');

    // 管理员的待办里能看到
    await createUser(ctx.db, { phone: '13800000002', roles: ['admin'] });
    const admin = new Client(ctx.app);
    await admin.login('13800000002');
    const items = (await admin.get('/api/todos')).json().items as Array<{ title: string; level: string }>;
    expect(items.some((i) => i.title.includes('26 小时') && i.level === 'warn')).toBe(true);
    const status = (await admin.get('/api/admin/system')).json();
    expect(status.backup.last.status).toBeDefined();
    expect(status.cert.exists).toBe(false);

    // 有了新备份，提醒自动消失
    writeFileSync(path.join(dir, backupName(new Date(Date.now() - 60 * 1000))), 'new');
    const r2 = await syncBackups(ctx.db, dir, ok);
    expect(r2.stale).toBe(false);
    expect(await openAlerts()).not.toContain('backup_stale');
  });

  it('刚装好、还没到第一次备份时间时不提醒', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'xh-bk-'));
    await ctx.db.updateTable('system_alerts').set({ resolved_at: new Date() }).where('resolved_at', 'is', null).execute();
    const r = await syncBackups(ctx.db, dir, { upload: async () => {} });
    expect(r.stale).toBe(false);
  });
});
