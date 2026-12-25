import { sql, type Kysely } from 'kysely';

// "作废这次导入"：在导入记录上留下谁、什么时候作废的

export async function up(db: Kysely<any>): Promise<void> {
  await sql
    .raw(
      `ALTER TABLE import_batches
        ADD COLUMN voided_by INT UNSIGNED NULL COMMENT '谁作废的',
        ADD COLUMN voided_at DATETIME(3) NULL COMMENT '作废时间，只作废历史价格',
        ADD CONSTRAINT fk_import_voided_by FOREIGN KEY (voided_by) REFERENCES users (id)`,
    )
    .execute(db);
}

export async function down(): Promise<void> {
  throw new Error('不支持回退迁移');
}
