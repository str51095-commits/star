import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';

export async function getSetting(db: Kysely<Database>, key: string, fallback = ''): Promise<string> {
  const row = await db.selectFrom('settings').select('v').where('k', '=', key).executeTakeFirst();
  return row?.v ?? fallback;
}
