import type { Kysely, Transaction } from 'kysely';
import type { Database } from '../db/schema.js';

export interface LogEntry {
  targetType: string;
  targetId: string | number;
  action: string;
  operatorId?: number | null;
  fromStatus?: string | null;
  toStatus?: string | null;
  detail?: Record<string, unknown> | null;
  ip?: string | null;
}

/** 写一条操作记录。操作记录只能新增，数据库账号没有修改和删除它的权限。 */
export async function writeLog(db: Kysely<Database> | Transaction<Database>, e: LogEntry): Promise<void> {
  await db
    .insertInto('operation_logs')
    .values({
      target_type: e.targetType,
      target_id: String(e.targetId),
      action: e.action,
      operator_id: e.operatorId ?? null,
      from_status: e.fromStatus ?? null,
      to_status: e.toStatus ?? null,
      detail: e.detail ? JSON.stringify(e.detail) : null,
      ip: e.ip ?? null,
    })
    .execute();
}
