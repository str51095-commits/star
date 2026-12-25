import { sql, type Kysely } from 'kysely';

// 第 2 个模块：物资、别名、供应商、资质、附件、Excel 导入记录、导入的历史价格

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
/** 查重用的字段：按字节比较，"é"和"e"不会被当成一样 */
const KEY_COL = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';

const statements = [
  `CREATE TABLE materials (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL COMMENT '物资名称',
    spec VARCHAR(150) NOT NULL DEFAULT '' COMMENT '规格型号，可以为空',
    name_key VARCHAR(200) ${KEY_COL} NOT NULL COMMENT '查重用：去掉空格、统一大小写和全半角',
    spec_key VARCHAR(300) ${KEY_COL} NOT NULL DEFAULT '',
    category VARCHAR(30) NOT NULL DEFAULT '其他',
    price_unit VARCHAR(10) NOT NULL COMMENT '计价单位，如 W、米',
    stock_unit VARCHAR(10) NOT NULL COMMENT '库存单位，如 块、米',
    units_per_stock DECIMAL(18,6) NOT NULL DEFAULT 1 COMMENT '1 个库存单位等于多少计价单位，如 1 块 = 550 W',
    name_py VARCHAR(100) NOT NULL DEFAULT '' COMMENT '名称拼音首字母',
    search_text TEXT NOT NULL COMMENT '搜索用：名称、规格、别名和它们的拼音首字母',
    low_stock DECIMAL(18,3) NULL COMMENT '低库存线（库存单位），空表示不提醒',
    status ENUM('active','merged') NOT NULL DEFAULT 'active',
    merged_into INT UNSIGNED NULL COMMENT '合并到哪一条',
    merged_by INT UNSIGNED NULL,
    merged_at DATETIME(3) NULL,
    qr_code VARCHAR(64) NULL COMMENT '二期预留：二维码编号',
    track_warranty TINYINT(1) NOT NULL DEFAULT 0 COMMENT '二期预留：是否登记质保',
    created_by INT UNSIGNED NULL,
    updated_by INT UNSIGNED NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_material_name_spec (name_key, spec_key),
    KEY idx_material_status (status, category),
    CONSTRAINT ck_material_factor CHECK (units_per_stock > 0),
    CONSTRAINT ck_material_low CHECK (low_stock IS NULL OR low_stock >= 0),
    CONSTRAINT fk_material_merged FOREIGN KEY (merged_into) REFERENCES materials (id)
  ) ${TABLE_OPTS} COMMENT='物资库，每种"名称+规格型号"一条'`,

  `CREATE TABLE material_aliases (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    material_id INT UNSIGNED NOT NULL,
    alias VARCHAR(260) NOT NULL,
    alias_key VARCHAR(500) ${KEY_COL} NOT NULL,
    created_by INT UNSIGNED NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    removed_by INT UNSIGNED NULL,
    removed_at DATETIME(3) NULL COMMENT '去掉别名只做标记，不删除',
    active_flag TINYINT GENERATED ALWAYS AS (IF(removed_at IS NULL, 1, NULL)) STORED,
    UNIQUE KEY uk_material_alias (material_id, alias_key, active_flag),
    CONSTRAINT fk_alias_material FOREIGN KEY (material_id) REFERENCES materials (id)
  ) ${TABLE_OPTS} COMMENT='物资别名'`,

  `CREATE TABLE suppliers (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL COMMENT '公司全称',
    name_key VARCHAR(200) ${KEY_COL} NOT NULL COMMENT '查重用：去掉空格、统一括号和全半角',
    credit_code VARCHAR(18) ${KEY_COL} NULL COMMENT '统一社会信用代码',
    contact VARCHAR(50) NULL,
    phone VARCHAR(50) NULL,
    address VARCHAR(200) NULL,
    main_products VARCHAR(300) NULL COMMENT '主营物资',
    invoice_info VARCHAR(500) NULL COMMENT '开票信息（不放银行账号）',
    search_text TEXT NOT NULL COMMENT '搜索用：名称和拼音首字母',
    status ENUM('new','normal','paused','blacklisted') NOT NULL DEFAULT 'new' COMMENT '新供应商/正常/暂停/黑名单',
    status_reason VARCHAR(200) NULL,
    status_by INT UNSIGNED NULL,
    status_at DATETIME(3) NULL,
    approved_at DATETIME(3) NULL COMMENT '第一次被认可的时间：总经理批准了它的采购单，或作为以前的供应商导入',
    created_by INT UNSIGNED NULL,
    updated_by INT UNSIGNED NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_supplier_name (name_key),
    UNIQUE KEY uk_supplier_credit (credit_code),
    KEY idx_supplier_status (status)
  ) ${TABLE_OPTS} COMMENT='供应商档案'`,

  `CREATE TABLE supplier_qualifications (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    supplier_id INT UNSIGNED NOT NULL,
    type ENUM('license','cert') NOT NULL COMMENT '营业执照/资质证书',
    name VARCHAR(100) NOT NULL,
    expires_on DATE NULL COMMENT '到期日，空表示长期有效',
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    KEY idx_qual_supplier (supplier_id),
    KEY idx_qual_expires (expires_on),
    CONSTRAINT fk_qual_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (id)
  ) ${TABLE_OPTS} COMMENT='供应商资质，只能作废不能删除'`,

  `CREATE TABLE attachments (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    owner_type VARCHAR(30) NOT NULL COMMENT '属于什么，如 supplier_qualification',
    owner_id INT UNSIGNED NOT NULL,
    storage_key VARCHAR(200) NOT NULL COMMENT '在 COS 私有存储桶里的位置',
    file_name VARCHAR(200) NOT NULL,
    mime VARCHAR(50) NOT NULL,
    size INT UNSIGNED NOT NULL,
    sha256 CHAR(64) NOT NULL,
    uploaded_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    UNIQUE KEY uk_attachment_key (storage_key),
    KEY idx_attachment_owner (owner_type, owner_id)
  ) ${TABLE_OPTS} COMMENT='附件，文件本身在 COS'`,

  `CREATE TABLE import_batches (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    type ENUM('suppliers','materials','prices') NOT NULL,
    file_name VARCHAR(200) NOT NULL,
    total_rows INT NOT NULL,
    success_rows INT NOT NULL,
    skipped_rows INT NOT NULL COMMENT '库里已经有、跳过的',
    failed_rows INT NOT NULL,
    errors JSON NULL COMMENT '出错的行和原因',
    imported_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT fk_import_user FOREIGN KEY (imported_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='Excel 导入记录'`,

  `CREATE TABLE imported_prices (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    batch_id INT UNSIGNED NOT NULL,
    material_id INT UNSIGNED NOT NULL,
    original_material_id INT UNSIGNED NULL COMMENT '物资合并前属于哪一条',
    supplier_id INT UNSIGNED NOT NULL,
    project_name VARCHAR(100) NULL COMMENT '以前的项目名称，只作显示',
    purchased_on DATE NOT NULL,
    unit_price DECIMAL(18,6) NOT NULL COMMENT '含税单价，元/计价单位',
    quantity DECIMAL(18,3) NULL COMMENT '数量，按计价单位',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    KEY idx_price_material (material_id, purchased_on),
    KEY idx_price_supplier (supplier_id, purchased_on),
    CONSTRAINT ck_price_positive CHECK (unit_price > 0),
    CONSTRAINT fk_price_batch FOREIGN KEY (batch_id) REFERENCES import_batches (id),
    CONSTRAINT fk_price_material FOREIGN KEY (material_id) REFERENCES materials (id),
    CONSTRAINT fk_price_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (id)
  ) ${TABLE_OPTS} COMMENT='系统上线前的采购价格'`,
];

export async function up(db: Kysely<any>): Promise<void> {
  for (const s of statements) {
    await sql.raw(s).execute(db);
  }
  // 两个人同时导入时排队用
  await db.insertInto('settings').values({ k: 'import_lock', v: '' }).execute();
}

export async function down(): Promise<void> {
  throw new Error('不支持回退迁移');
}
