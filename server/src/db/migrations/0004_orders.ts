import { sql, type Kysely } from 'kysely';

// 第 3 个模块：项目、采购单、采购明细、审批记录、单号、个人习惯

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
const KEY_COL = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';

const statements = [
  `CREATE TABLE projects (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    name_key VARCHAR(200) ${KEY_COL} NOT NULL COMMENT '查重用',
    code VARCHAR(50) NULL COMMENT '预留：项目编号',
    status ENUM('active','ended') NOT NULL DEFAULT 'active' COMMENT '进行中/已结束',
    is_stock TINYINT(1) NOT NULL DEFAULT 0 COMMENT '固定项目"仓库备货"',
    budget BIGINT NULL COMMENT '二期预留：采购预算（分）',
    capacity_kw DECIMAL(18,3) NULL COMMENT '二期预留：装机容量',
    created_by INT UNSIGNED NULL,
    ended_by INT UNSIGNED NULL,
    ended_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_project_name (name_key)
  ) ${TABLE_OPTS} COMMENT='光伏项目'`,

  `CREATE TABLE doc_sequences (
    prefix VARCHAR(4) NOT NULL,
    day CHAR(8) NOT NULL,
    last_no INT UNSIGNED NOT NULL,
    PRIMARY KEY (prefix, day)
  ) ${TABLE_OPTS} COMMENT='每天的单号用到第几号'`,

  `CREATE TABLE purchase_orders (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_no VARCHAR(20) NULL COMMENT '第一次提交或交给采购员时生成',
    client_key VARCHAR(40) ${KEY_COL} NOT NULL COMMENT '手机端生成，防止重复新建',
    status ENUM('draft','to_fill','pending','rejected','to_pay','revising','to_receive','partial','to_invoice','done','voided') NOT NULL DEFAULT 'draft',
    draft JSON NULL COMMENT '正在填写的内容；提交后以采购明细为准',
    rev INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '每改一次加 1，防止互相覆盖',
    version INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '第几次提交审批',
    project_id INT UNSIGNED NULL,
    supplier_id INT UNSIGNED NULL,
    summary VARCHAR(300) NOT NULL DEFAULT '' COMMENT '列表里显示的物资摘要',
    freight BIGINT NOT NULL DEFAULT 0 COMMENT '运费（分）',
    total BIGINT NOT NULL DEFAULT 0 COMMENT '总金额（分），含运费',
    urgent TINYINT(1) NOT NULL DEFAULT 0,
    urgent_reason VARCHAR(200) NULL,
    expected_on DATE NULL COMMENT '预计到货日',
    delivery_type ENUM('warehouse','site') NOT NULL DEFAULT 'warehouse' COMMENT '仓库/项目现场',
    address VARCHAR(200) NULL,
    receiver VARCHAR(50) NULL,
    remark VARCHAR(500) NULL,
    created_by INT UNSIGNED NOT NULL COMMENT '提交人',
    submitted_by INT UNSIGNED NULL COMMENT '实际填写并提交审批的人',
    submitted_at DATETIME(3) NULL,
    approved_by INT UNSIGNED NULL,
    approved_at DATETIME(3) NULL,
    approved_amount BIGINT NULL COMMENT '批准的总金额（分）',
    reject_reason VARCHAR(200) NULL,
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    void_reason VARCHAR(200) NULL,
    deleted_at DATETIME(3) NULL COMMENT '从没提交过的草稿，自己删除的',
    source VARCHAR(20) NOT NULL DEFAULT 'manual' COMMENT '二期预留：手工/复制/拍照/粘贴',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_order_no (order_no),
    UNIQUE KEY uk_order_client (created_by, client_key),
    KEY idx_order_status (status, submitted_at),
    KEY idx_order_project (project_id, submitted_at),
    KEY idx_order_supplier (supplier_id, approved_at),
    CONSTRAINT ck_order_money CHECK (freight >= 0 AND total >= 0),
    CONSTRAINT fk_order_project FOREIGN KEY (project_id) REFERENCES projects (id),
    CONSTRAINT fk_order_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (id),
    CONSTRAINT fk_order_creator FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='采购单'`,

  `CREATE TABLE purchase_order_items (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_id INT UNSIGNED NOT NULL,
    version INT UNSIGNED NOT NULL COMMENT '第几次提交的内容，每次提交都另存一份',
    line_no INT UNSIGNED NOT NULL,
    material_id INT UNSIGNED NOT NULL,
    original_material_id INT UNSIGNED NULL COMMENT '物资合并前属于哪一条',
    name VARCHAR(100) NOT NULL COMMENT '提交时的名称、规格、单位',
    spec VARCHAR(150) NOT NULL,
    price_unit VARCHAR(10) NOT NULL,
    stock_unit VARCHAR(10) NOT NULL,
    units_per_stock DECIMAL(18,6) NOT NULL,
    quantity DECIMAL(18,3) NOT NULL COMMENT '数量（库存单位）',
    price_quantity DECIMAL(30,9) NOT NULL COMMENT '计价数量 = 数量 × 换算',
    unit_price DECIMAL(18,6) NOT NULL COMMENT '含税单价，元/计价单位',
    amount BIGINT NOT NULL COMMENT '小计（分）',
    last_price DECIMAL(18,6) NULL COMMENT '提交（批准）时的上次单价',
    last_date DATE NULL,
    last_supplier VARCHAR(100) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_order_line (order_id, version, line_no),
    KEY idx_item_material (material_id),
    CONSTRAINT ck_item_positive CHECK (quantity > 0 AND unit_price > 0 AND amount > 0),
    CONSTRAINT fk_item_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id),
    CONSTRAINT fk_item_material FOREIGN KEY (material_id) REFERENCES materials (id)
  ) ${TABLE_OPTS} COMMENT='采购明细'`,

  `CREATE TABLE order_approvals (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_id INT UNSIGNED NOT NULL,
    version INT UNSIGNED NOT NULL,
    action ENUM('approve','reject') NOT NULL,
    approver_id INT UNSIGNED NOT NULL,
    reason VARCHAR(200) NULL,
    is_batch TINYINT(1) NOT NULL DEFAULT 0,
    snapshot JSON NOT NULL COMMENT '审批时的完整内容',
    on_behalf_of INT UNSIGNED NULL COMMENT '二期预留：代谁审批',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_approval_version (order_id, version),
    CONSTRAINT fk_approval_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id),
    CONSTRAINT fk_approval_user FOREIGN KEY (approver_id) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='审批记录，只追加；每次提交只能审批一次'`,

  `CREATE TABLE user_prefs (
    user_id INT UNSIGNED NOT NULL PRIMARY KEY,
    project_id INT UNSIGNED NULL,
    delivery_type ENUM('warehouse','site') NOT NULL DEFAULT 'warehouse',
    address VARCHAR(200) NULL,
    receiver VARCHAR(50) NULL,
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    CONSTRAINT fk_pref_user FOREIGN KEY (user_id) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='自动记住上次填的内容'`,
];

export async function up(db: Kysely<any>): Promise<void> {
  for (const s of statements) {
    await sql.raw(s).execute(db);
  }
  await db.insertInto('projects').values({ name: '仓库备货', name_key: '仓库备货', is_stock: 1 }).execute();
}

export async function down(): Promise<void> {
  throw new Error('不支持回退迁移');
}
