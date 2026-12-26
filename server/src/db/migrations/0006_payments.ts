import { sql, type Kysely } from 'kysely';

// 第 5 个模块：收款账户、付款登记

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';

const statements = [
  `CREATE TABLE supplier_bank_accounts (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    supplier_id INT UNSIGNED NOT NULL,
    holder VARCHAR(100) NOT NULL COMMENT '户名',
    bank VARCHAR(100) NOT NULL COMMENT '开户行',
    account_enc VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '账号，加密保存',
    account_tail VARCHAR(4) NOT NULL COMMENT '账号后 4 位',
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    void_reason VARCHAR(200) NULL,
    KEY idx_account_supplier (supplier_id),
    CONSTRAINT fk_account_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (id),
    CONSTRAINT fk_account_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='供应商收款账户，财务付款时填，只增不改'`,

  `CREATE TABLE payments (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_id INT UNSIGNED NOT NULL,
    order_version INT UNSIGNED NOT NULL COMMENT '付的是第几次提交的内容',
    amount BIGINT NOT NULL COMMENT '分，等于批准的总金额',
    account_id INT UNSIGNED NOT NULL,
    paid_on DATE NOT NULL,
    created_by INT UNSIGNED NOT NULL COMMENT '登记的财务',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    void_reason VARCHAR(200) NULL,
    active_order_id INT UNSIGNED GENERATED ALWAYS AS (IF(voided_at IS NULL, order_id, NULL)) VIRTUAL COMMENT '保证每张单只有一笔有效付款',
    UNIQUE KEY uk_payment_active (active_order_id),
    KEY idx_payment_order (order_id),
    KEY idx_payment_account (account_id),
    CONSTRAINT ck_payment_amount CHECK (amount > 0),
    CONSTRAINT fk_payment_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id),
    CONSTRAINT fk_payment_account FOREIGN KEY (account_id) REFERENCES supplier_bank_accounts (id),
    CONSTRAINT fk_payment_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='付款登记，每张单只能有一笔有效的'`,
];

export async function up(db: Kysely<any>): Promise<void> {
  for (const s of statements) await sql.raw(s).execute(db);
}

export async function down(): Promise<void> {
  throw new Error('不支持回退迁移');
}
