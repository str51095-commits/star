import { sql, type Kysely } from 'kysely';

// 第 9 个模块：预支、垫付、应酬

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
const KEY_COL = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';

const statements = [
  `CREATE TABLE expenses (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    doc_no VARCHAR(20) NOT NULL COMMENT '费用单 FY',
    client_key VARCHAR(40) ${KEY_COL} NOT NULL COMMENT '网页生成，防止重复提交',
    type ENUM('advance','reimburse','entertain') NOT NULL COMMENT '预支/垫付/应酬',
    status ENUM('pending','rejected','to_pay','to_settle','settling','to_balance','done','voided') NOT NULL DEFAULT 'pending'
      COMMENT '待审批/已驳回/待付款/已付待报销/报销待审批/待多退少补/已完成/已作废',
    version INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '每次变化加 1：审批和付款时核对，免得看的是旧内容',
    project_id INT UNSIGNED NULL COMMENT '可以不选',
    reason VARCHAR(500) NOT NULL COMMENT '事由',
    occurred_on DATE NULL COMMENT '垫付是花钱那天，应酬是哪天请客，预支不填',
    amount BIGINT NOT NULL COMMENT '申请金额，分',
    actual_amount BIGINT NULL COMMENT '预支、应酬实际花了多少，分',
    settle_note VARCHAR(500) NULL COMMENT '报销说明',
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    submitted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '最近一次提交审批',
    approved_by INT UNSIGNED NULL,
    approved_at DATETIME(3) NULL,
    settle_approved_by INT UNSIGNED NULL,
    settle_approved_at DATETIME(3) NULL,
    reject_reason VARCHAR(200) NULL COMMENT '最近一次驳回的原因',
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    void_reason VARCHAR(200) NULL,
    UNIQUE KEY uk_expense_no (doc_no),
    UNIQUE KEY uk_expense_client (created_by, client_key),
    KEY idx_expense_status (status, id),
    KEY idx_expense_project (project_id),
    CONSTRAINT ck_expense_amount CHECK (amount > 0 AND (actual_amount IS NULL OR actual_amount >= 0)),
    CONSTRAINT fk_expense_project FOREIGN KEY (project_id) REFERENCES projects (id),
    CONSTRAINT fk_expense_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='预支、垫付、应酬申请'`,

  `CREATE TABLE expense_payments (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    expense_id INT UNSIGNED NOT NULL,
    kind ENUM('pay','topup','refund') NOT NULL COMMENT '付款/补付差额/员工退回多余的',
    amount BIGINT NOT NULL COMMENT '分，都是正数',
    paid_on DATE NOT NULL,
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    void_reason VARCHAR(200) NULL,
    active_kind VARCHAR(10) GENERATED ALWAYS AS (IF(voided_at IS NULL, IF(kind = 'pay', 'pay', 'balance'), NULL)) STORED,
    UNIQUE KEY uk_expense_payment_active (expense_id, active_kind),
    CONSTRAINT ck_expense_payment CHECK (amount > 0),
    CONSTRAINT fk_expense_payment FOREIGN KEY (expense_id) REFERENCES expenses (id),
    CONSTRAINT fk_expense_payment_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='费用付款登记；登记错了只能作废'`,

  `ALTER TABLE notify_messages
    ADD COLUMN expense_id INT UNSIGNED NULL COMMENT '关联费用单' AFTER order_version,
    ADD COLUMN expense_version INT UNSIGNED NULL AFTER expense_id,
    ADD CONSTRAINT fk_notify_expense FOREIGN KEY (expense_id) REFERENCES expenses (id)`,
];

export async function up(db: Kysely<any>): Promise<void> {
  for (const s of statements) await sql.raw(s).execute(db);
}

export async function down(): Promise<void> {
  throw new Error('不支持回退迁移');
}
