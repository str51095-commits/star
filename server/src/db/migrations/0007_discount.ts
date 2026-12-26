import { sql, type Kysely } from 'kysely';

// 采购单加"优惠"；赠送的物资单价可以是 0

const statements = [
  `ALTER TABLE purchase_orders
    ADD COLUMN discount BIGINT NOT NULL DEFAULT 0 COMMENT '优惠（分），总金额里已经减掉' AFTER freight,
    ADD CONSTRAINT ck_order_discount CHECK (discount >= 0)`,
  `ALTER TABLE purchase_order_items
    DROP CHECK ck_item_positive,
    ADD CONSTRAINT ck_item_positive CHECK (quantity > 0 AND unit_price >= 0 AND amount >= 0 AND (unit_price = 0 OR amount > 0))`,
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const s of statements) await sql.raw(s).execute(db);
}

export async function down(): Promise<void> {
  throw new Error('不支持回退迁移');
}
