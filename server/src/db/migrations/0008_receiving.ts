import { sql, type Kysely } from 'kysely';

// 第 6 个模块：到货验收、入库、异常处理、退款、发票、评分

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
const KEY_COL = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';

const statements = [
  `ALTER TABLE purchase_orders
    ADD COLUMN invoice_done_by INT UNSIGNED NULL COMMENT '谁勾选了"发票已全部上传"',
    ADD COLUMN invoice_done_at DATETIME(3) NULL COMMENT '发票传齐的时间，空表示还没传齐',
    ADD COLUMN done_at DATETIME(3) NULL COMMENT '完成时间'`,

  `ALTER TABLE purchase_order_items
    ADD COLUMN received DECIMAL(18,3) NOT NULL DEFAULT 0 COMMENT '累计实收（库存单位）',
    ADD COLUMN accepted DECIMAL(18,3) NOT NULL DEFAULT 0 COMMENT '累计合格入库',
    ADD COLUMN settled DECIMAL(18,3) NOT NULL DEFAULT 0 COMMENT '不用再等的数量 = 合格入库 + 退款或还没定怎么处理的；数量减去它就是还没到的',
    ADD CONSTRAINT ck_item_received CHECK (accepted >= 0 AND received >= accepted AND settled >= accepted AND settled <= quantity)`,

  `CREATE TABLE deliveries (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_id INT UNSIGNED NOT NULL,
    batch_no INT UNSIGNED NOT NULL COMMENT '第几批，作废的也占号',
    client_key VARCHAR(40) ${KEY_COL} NOT NULL COMMENT '网页生成，防止重复提交',
    delivered_on DATE NOT NULL COMMENT '到货日期',
    expected_on DATE NULL COMMENT '验收时的预计到货日，算准时到货率用',
    delivery_type ENUM('warehouse','site') NOT NULL COMMENT '进仓库/直接到项目现场',
    remark VARCHAR(500) NULL,
    created_by INT UNSIGNED NOT NULL COMMENT '验收人',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    void_reason VARCHAR(200) NULL,
    UNIQUE KEY uk_delivery_batch (order_id, batch_no),
    UNIQUE KEY uk_delivery_client (order_id, client_key),
    CONSTRAINT fk_delivery_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id),
    CONSTRAINT fk_delivery_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='到货批次（验收记录）'`,

  `CREATE TABLE delivery_items (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    delivery_id INT UNSIGNED NOT NULL,
    order_item_id INT UNSIGNED NOT NULL,
    received DECIMAL(18,3) NOT NULL COMMENT '实收（库存单位）',
    accepted DECIMAL(18,3) NOT NULL COMMENT '合格',
    reason VARCHAR(200) NULL COMMENT '不合格原因',
    UNIQUE KEY uk_delivery_item (delivery_id, order_item_id),
    KEY idx_delivery_order_item (order_item_id),
    CONSTRAINT ck_delivery_item CHECK (received > 0 AND accepted >= 0 AND accepted <= received AND (accepted = received OR reason IS NOT NULL)),
    CONSTRAINT fk_delivery_item FOREIGN KEY (delivery_id) REFERENCES deliveries (id),
    CONSTRAINT fk_delivery_order_item FOREIGN KEY (order_item_id) REFERENCES purchase_order_items (id)
  ) ${TABLE_OPTS} COMMENT='每一批每种物资收了多少，只追加'`,

  `CREATE TABLE refunds (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_id INT UNSIGNED NOT NULL,
    amount BIGINT NOT NULL COMMENT '到账金额（分）',
    refunded_on DATE NOT NULL COMMENT '到账日期',
    created_by INT UNSIGNED NOT NULL COMMENT '登记的财务',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_by INT UNSIGNED NULL,
    voided_at DATETIME(3) NULL,
    void_reason VARCHAR(200) NULL,
    KEY idx_refund_order (order_id),
    CONSTRAINT ck_refund_amount CHECK (amount > 0),
    CONSTRAINT fk_refund_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id),
    CONSTRAINT fk_refund_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='财务登记的退款，一笔可以对应几个异常'`,

  `CREATE TABLE order_exceptions (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_id INT UNSIGNED NOT NULL,
    order_item_id INT UNSIGNED NOT NULL,
    type ENUM('rejected','short') NOT NULL COMMENT '不合格/数量不足',
    quantity DECIMAL(18,3) NOT NULL COMMENT '库存单位',
    note VARCHAR(200) NULL COMMENT '不合格原因或缺货说明',
    delivery_id INT UNSIGNED NULL COMMENT '不合格的是哪一批',
    method ENUM('resend','exchange','refund') NULL COMMENT '补货/换货/退款，空表示还没定',
    method_by INT UNSIGNED NULL,
    method_at DATETIME(3) NULL,
    refund_id INT UNSIGNED NULL COMMENT '财务登记退款以后才有',
    closed_at DATETIME(3) NULL COMMENT '处理完的时间',
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    voided_at DATETIME(3) NULL COMMENT '那一批验收作废了，这条跟着作废',
    KEY idx_exception_order (order_id),
    KEY idx_exception_open (closed_at, voided_at),
    CONSTRAINT ck_exception_quantity CHECK (quantity > 0),
    CONSTRAINT fk_exception_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id),
    CONSTRAINT fk_exception_item FOREIGN KEY (order_item_id) REFERENCES purchase_order_items (id),
    CONSTRAINT fk_exception_delivery FOREIGN KEY (delivery_id) REFERENCES deliveries (id),
    CONSTRAINT fk_exception_refund FOREIGN KEY (refund_id) REFERENCES refunds (id),
    CONSTRAINT fk_exception_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='到货异常'`,

  `CREATE TABLE supplier_ratings (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_id INT UNSIGNED NOT NULL,
    supplier_id INT UNSIGNED NOT NULL,
    stars TINYINT UNSIGNED NOT NULL,
    comment VARCHAR(200) NULL,
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_rating_order (order_id),
    KEY idx_rating_supplier (supplier_id),
    CONSTRAINT ck_rating_stars CHECK (stars BETWEEN 1 AND 5),
    CONSTRAINT fk_rating_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id),
    CONSTRAINT fk_rating_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (id),
    CONSTRAINT fk_rating_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='供应商评分，每单一次'`,

  `CREATE TABLE warehouses (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(50) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
  ) ${TABLE_OPTS} COMMENT='仓库，第一期只有一个'`,

  `CREATE TABLE stock (
    material_id INT UNSIGNED NOT NULL,
    warehouse_id INT UNSIGNED NOT NULL,
    quantity DECIMAL(18,3) NOT NULL COMMENT '库存单位',
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (material_id, warehouse_id),
    CONSTRAINT ck_stock_not_negative CHECK (quantity >= 0),
    CONSTRAINT fk_stock_material FOREIGN KEY (material_id) REFERENCES materials (id),
    CONSTRAINT fk_stock_warehouse FOREIGN KEY (warehouse_id) REFERENCES warehouses (id)
  ) ${TABLE_OPTS} COMMENT='每种物资现在有多少，只能跟着出入库单变'`,

  `CREATE TABLE stock_docs (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    doc_no VARCHAR(20) NOT NULL,
    type ENUM('purchase_in','direct_in','direct_out','merge') NOT NULL COMMENT '采购入库/直发入库/直发出库/物资合并',
    warehouse_id INT UNSIGNED NOT NULL,
    project_id INT UNSIGNED NULL COMMENT '出库到哪个项目',
    delivery_id INT UNSIGNED NULL COMMENT '来自哪一批验收',
    reversal_of INT UNSIGNED NULL COMMENT '冲销哪一张；验收作废时用',
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_stock_doc_no (doc_no),
    UNIQUE KEY uk_stock_doc_reversal (reversal_of),
    KEY idx_stock_doc_delivery (delivery_id),
    KEY idx_stock_doc_project (project_id),
    CONSTRAINT fk_stock_doc_warehouse FOREIGN KEY (warehouse_id) REFERENCES warehouses (id),
    CONSTRAINT fk_stock_doc_project FOREIGN KEY (project_id) REFERENCES projects (id),
    CONSTRAINT fk_stock_doc_delivery FOREIGN KEY (delivery_id) REFERENCES deliveries (id),
    CONSTRAINT fk_stock_doc_reversal FOREIGN KEY (reversal_of) REFERENCES stock_docs (id),
    CONSTRAINT fk_stock_doc_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='出入库单'`,

  `CREATE TABLE stock_doc_items (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    doc_id INT UNSIGNED NOT NULL,
    material_id INT UNSIGNED NOT NULL,
    quantity DECIMAL(18,3) NOT NULL COMMENT '正数进、负数出',
    stock_unit VARCHAR(10) NOT NULL,
    order_item_id INT UNSIGNED NULL,
    unit_cost DECIMAL(18,6) NULL COMMENT '二期预留：单位成本',
    KEY idx_stock_doc_item_doc (doc_id),
    KEY idx_stock_doc_item_material (material_id),
    CONSTRAINT ck_stock_doc_item CHECK (quantity <> 0),
    CONSTRAINT fk_stock_doc_item_doc FOREIGN KEY (doc_id) REFERENCES stock_docs (id),
    CONSTRAINT fk_stock_doc_item_material FOREIGN KEY (material_id) REFERENCES materials (id),
    CONSTRAINT fk_stock_doc_item_order FOREIGN KEY (order_item_id) REFERENCES purchase_order_items (id)
  ) ${TABLE_OPTS} COMMENT='出入库单里的物资'`,

  `CREATE TABLE stock_ledger (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    material_id INT UNSIGNED NOT NULL,
    warehouse_id INT UNSIGNED NOT NULL,
    doc_id INT UNSIGNED NOT NULL,
    change_qty DECIMAL(18,3) NOT NULL,
    balance DECIMAL(18,3) NOT NULL COMMENT '变动以后还有多少',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    KEY idx_ledger_material (material_id, id),
    CONSTRAINT ck_ledger_balance CHECK (balance >= 0),
    CONSTRAINT fk_ledger_material FOREIGN KEY (material_id) REFERENCES materials (id),
    CONSTRAINT fk_ledger_warehouse FOREIGN KEY (warehouse_id) REFERENCES warehouses (id),
    CONSTRAINT fk_ledger_doc FOREIGN KEY (doc_id) REFERENCES stock_docs (id)
  ) ${TABLE_OPTS} COMMENT='库存流水，每变动一次记一条，只追加'`,
];

export async function up(db: Kysely<any>): Promise<void> {
  for (const s of statements) await sql.raw(s).execute(db);
  await db.insertInto('warehouses').values({ id: 1, name: '仓库' }).execute();
}

export async function down(): Promise<void> {
  throw new Error('不支持回退迁移');
}
