import { sql, type Kysely } from 'kysely';

// 第 8 个模块：第二期预留的表和字段。只建好，第一期的程序不读也不写。

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';

const statements = [
  `ALTER TABLE stock_doc_items ADD COLUMN amount BIGINT NULL COMMENT '二期预留：成本金额（分）' AFTER unit_cost`,

  `CREATE TABLE recognition_jobs (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    type ENUM('photo','text') NOT NULL COMMENT '拍照填单/粘贴填单',
    status ENUM('pending','done','failed') NOT NULL DEFAULT 'pending',
    attachment_id INT UNSIGNED NULL,
    source_text TEXT NULL,
    result JSON NULL,
    error VARCHAR(500) NULL,
    order_id INT UNSIGNED NULL COMMENT '最后填进了哪张采购单',
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    finished_at DATETIME(3) NULL,
    CONSTRAINT fk_recognition_file FOREIGN KEY (attachment_id) REFERENCES attachments (id),
    CONSTRAINT fk_recognition_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id),
    CONSTRAINT fk_recognition_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='二期预留：拍照、粘贴填单的识别任务'`,

  `CREATE TABLE kit_templates (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL COMMENT '如：车棚、彩钢瓦屋顶',
    remark VARCHAR(500) NULL,
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    CONSTRAINT fk_kit_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='二期预留：材料包'`,

  `CREATE TABLE kit_template_items (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    kit_id INT UNSIGNED NOT NULL,
    material_id INT UNSIGNED NOT NULL,
    quantity_per_kw DECIMAL(18,6) NOT NULL COMMENT '每 kW 装机用多少（库存单位）',
    UNIQUE KEY uk_kit_item (kit_id, material_id),
    CONSTRAINT ck_kit_item CHECK (quantity_per_kw > 0),
    CONSTRAINT fk_kit_item_kit FOREIGN KEY (kit_id) REFERENCES kit_templates (id),
    CONSTRAINT fk_kit_item_material FOREIGN KEY (material_id) REFERENCES materials (id)
  ) ${TABLE_OPTS} COMMENT='二期预留：材料包里的物资'`,

  `CREATE TABLE warranties (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    serial_no VARCHAR(100) NOT NULL COMMENT '序列号',
    material_id INT UNSIGNED NOT NULL,
    supplier_id INT UNSIGNED NULL,
    order_id INT UNSIGNED NULL,
    project_id INT UNSIGNED NULL,
    starts_on DATE NULL,
    ends_on DATE NULL COMMENT '质保到期日',
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    KEY idx_warranty_serial (serial_no),
    KEY idx_warranty_end (ends_on),
    CONSTRAINT fk_warranty_material FOREIGN KEY (material_id) REFERENCES materials (id),
    CONSTRAINT fk_warranty_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (id),
    CONSTRAINT fk_warranty_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id),
    CONSTRAINT fk_warranty_project FOREIGN KEY (project_id) REFERENCES projects (id),
    CONSTRAINT fk_warranty_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='二期预留：质保台账'`,

  `CREATE TABLE approval_delegations (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    from_user_id INT UNSIGNED NOT NULL COMMENT '总经理',
    to_user_id INT UNSIGNED NOT NULL COMMENT '代批的人',
    starts_at DATETIME(3) NOT NULL,
    ends_at DATETIME(3) NOT NULL COMMENT '到期自动失效',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    revoked_at DATETIME(3) NULL,
    CONSTRAINT ck_delegation CHECK (ends_at > starts_at AND from_user_id <> to_user_id),
    CONSTRAINT fk_delegation_from FOREIGN KEY (from_user_id) REFERENCES users (id),
    CONSTRAINT fk_delegation_to FOREIGN KEY (to_user_id) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='二期预留：临时代批'`,
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const s of statements) await sql.raw(s).execute(db);
}

export async function down(): Promise<void> {
  throw new Error('不支持回退迁移');
}
