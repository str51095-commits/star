import { sql, type Kysely } from 'kysely';

// 第 7 个模块：领用、退库、盘点

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
const KEY_COL = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';

const statements = [
  `CREATE TABLE stock_requests (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    doc_no VARCHAR(20) NOT NULL COMMENT '领用单 LY，退库单 TK',
    client_key VARCHAR(40) ${KEY_COL} NOT NULL COMMENT '网页生成，防止重复提交',
    type ENUM('issue','return') NOT NULL COMMENT '领用/退库',
    status ENUM('pending','done','rejected','cancelled') NOT NULL DEFAULT 'pending' COMMENT '待确认/已出入库/已退回/已撤销',
    warehouse_id INT UNSIGNED NOT NULL,
    project_id INT UNSIGNED NOT NULL,
    remark VARCHAR(500) NULL,
    created_by INT UNSIGNED NOT NULL COMMENT '领用人或退库人',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    handled_by INT UNSIGNED NULL COMMENT '确认或退回的仓管；撤销的是本人',
    handled_at DATETIME(3) NULL,
    reject_reason VARCHAR(200) NULL,
    UNIQUE KEY uk_stock_request_no (doc_no),
    UNIQUE KEY uk_stock_request_client (created_by, client_key),
    KEY idx_stock_request_status (status, id),
    KEY idx_stock_request_project (project_id),
    CONSTRAINT fk_stock_request_warehouse FOREIGN KEY (warehouse_id) REFERENCES warehouses (id),
    CONSTRAINT fk_stock_request_project FOREIGN KEY (project_id) REFERENCES projects (id),
    CONSTRAINT fk_stock_request_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='领用单和退库单'`,

  `CREATE TABLE stock_request_items (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    request_id INT UNSIGNED NOT NULL,
    material_id INT UNSIGNED NOT NULL,
    name VARCHAR(100) NOT NULL COMMENT '提交时的名称',
    spec VARCHAR(150) NOT NULL DEFAULT '',
    stock_unit VARCHAR(10) NOT NULL,
    quantity DECIMAL(18,3) NOT NULL,
    KEY idx_stock_request_item (request_id),
    KEY idx_stock_request_item_material (material_id),
    CONSTRAINT ck_stock_request_item CHECK (quantity > 0),
    CONSTRAINT fk_stock_request_item FOREIGN KEY (request_id) REFERENCES stock_requests (id),
    CONSTRAINT fk_stock_request_item_material FOREIGN KEY (material_id) REFERENCES materials (id)
  ) ${TABLE_OPTS} COMMENT='领用、退库的物资'`,

  `CREATE TABLE stocktakes (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    doc_no VARCHAR(20) NOT NULL COMMENT '盘点单 PD',
    status ENUM('counting','review','done','voided') NOT NULL DEFAULT 'counting' COMMENT '盘点中/待复核/已生效/已作废',
    version INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '第几次提交复核；复核时核对，免得看的是旧内容',
    warehouse_id INT UNSIGNED NOT NULL,
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    submitted_by INT UNSIGNED NULL,
    submitted_at DATETIME(3) NULL,
    reviewed_by INT UNSIGNED NULL COMMENT '复核人，不能是盘点的人',
    reviewed_at DATETIME(3) NULL,
    return_reason VARCHAR(200) NULL COMMENT '最近一次退回的原因',
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    void_reason VARCHAR(200) NULL,
    UNIQUE KEY uk_stocktake_no (doc_no),
    KEY idx_stocktake_status (status),
    CONSTRAINT fk_stocktake_warehouse FOREIGN KEY (warehouse_id) REFERENCES warehouses (id),
    CONSTRAINT fk_stocktake_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='盘点单'`,

  `CREATE TABLE stocktake_items (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    stocktake_id INT UNSIGNED NOT NULL,
    material_id INT UNSIGNED NOT NULL,
    name VARCHAR(100) NOT NULL,
    spec VARCHAR(150) NOT NULL DEFAULT '',
    stock_unit VARCHAR(10) NOT NULL,
    book_qty DECIMAL(18,3) NOT NULL COMMENT '填实盘数那一刻的账面数',
    actual_qty DECIMAL(18,3) NULL COMMENT '实盘数；空表示这次没盘',
    reason VARCHAR(200) NULL COMMENT '差异原因',
    counted_by INT UNSIGNED NOT NULL,
    counted_at DATETIME(3) NOT NULL,
    UNIQUE KEY uk_stocktake_item (stocktake_id, material_id),
    KEY idx_stocktake_item_material (material_id),
    CONSTRAINT ck_stocktake_item CHECK (book_qty >= 0 AND (actual_qty IS NULL OR actual_qty >= 0)),
    CONSTRAINT fk_stocktake_item FOREIGN KEY (stocktake_id) REFERENCES stocktakes (id),
    CONSTRAINT fk_stocktake_item_material FOREIGN KEY (material_id) REFERENCES materials (id),
    CONSTRAINT fk_stocktake_item_user FOREIGN KEY (counted_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='盘点结果；差异 = 实盘数 - 账面数'`,

  `ALTER TABLE stock_docs
    MODIFY COLUMN type ENUM('purchase_in','direct_in','direct_out','merge','issue_out','return_in','stocktake') NOT NULL COMMENT '采购入库/直发入库/直发出库/物资合并/领用出库/退库入库/盘点调整',
    ADD COLUMN request_id INT UNSIGNED NULL COMMENT '来自哪张领用单或退库单' AFTER delivery_id,
    ADD COLUMN stocktake_id INT UNSIGNED NULL COMMENT '来自哪张盘点单' AFTER request_id,
    ADD UNIQUE KEY uk_stock_doc_request (request_id),
    ADD UNIQUE KEY uk_stock_doc_stocktake (stocktake_id),
    ADD CONSTRAINT fk_stock_doc_request FOREIGN KEY (request_id) REFERENCES stock_requests (id),
    ADD CONSTRAINT fk_stock_doc_stocktake FOREIGN KEY (stocktake_id) REFERENCES stocktakes (id)`,
];

export async function up(db: Kysely<any>): Promise<void> {
  for (const s of statements) await sql.raw(s).execute(db);
}

export async function down(): Promise<void> {
  throw new Error('不支持回退迁移');
}
