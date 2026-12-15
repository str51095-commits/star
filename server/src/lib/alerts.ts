import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';

/** 提一条管理员提醒；同一件事（dedupe_key）只保留一条未处理的，重复出现只更新内容和时间。 */
export async function raiseAlert(
  db: Kysely<Database>,
  a: { type: string; key: string; title: string; detail?: string },
): Promise<void> {
  const now = new Date();
  const open = await db
    .selectFrom('system_alerts')
    .select('id')
    .where('dedupe_key', '=', a.key)
    .where('resolved_at', 'is', null)
    .executeTakeFirst();
  if (open) {
    await db
      .updateTable('system_alerts')
      .set({ title: a.title, detail: a.detail ?? null, last_seen_at: now })
      .where('id', '=', open.id)
      .execute();
    return;
  }
  try {
    await db
      .insertInto('system_alerts')
      .values({ type: a.type, dedupe_key: a.key, title: a.title, detail: a.detail ?? null, last_seen_at: now })
      .execute();
  } catch (err) {
    // 两个进程同时插入时，唯一索引会挡住第二条，忽略即可
    if (!(err instanceof Error && /Duplicate entry/.test(err.message))) throw err;
  }
}

/** 问题已经自动恢复时，把对应提醒标为已处理。 */
export async function resolveAlert(db: Kysely<Database>, key: string, by: number | null = null): Promise<void> {
  await db
    .updateTable('system_alerts')
    .set({ resolved_at: new Date(), resolved_by: by })
    .where('dedupe_key', '=', key)
    .where('resolved_at', 'is', null)
    .execute();
}
