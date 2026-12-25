import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';

export async function getSetting(db: Kysely<Database>, key: string, fallback = ''): Promise<string> {
  const row = await db.selectFrom('settings').select('v').where('k', '=', key).executeTakeFirst();
  return row?.v ?? fallback;
}

export async function setSetting(db: Kysely<Database>, key: string, value: string): Promise<void> {
  await db.insertInto('settings').values({ k: key, v: value }).onDuplicateKeyUpdate({ v: value }).execute();
}
