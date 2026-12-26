import { sql, type Kysely } from 'kysely';

// 第 10 个模块：项目经理、项目用料清单

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
const KEY_COL = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';

const statements = [
  `ALTER TABLE user_roles
    MODIFY COLUMN role ENUM('gm','buyer','finance','warehouse','admin','pm') NOT NULL COMMENT '总经理/采购员/财务/仓管/管理员/项目经理'`,

  `ALTER TABLE projects
    ADD COLUMN manager_id INT UNSIGNED NULL COMMENT '项目经理' AFTER capacity_kw,
    ADD KEY idx_project_manager (manager_id),
    ADD CONSTRAINT fk_project_manager FOREIGN KEY (manager_id) REFERENCES users (id)`,

  // 每改一次存成新的一版，旧的留着，能查到当时是多少
  `CREATE TABLE project_lists (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    project_id INT UNSIGNED NOT NULL,
    version INT UNSIGNED NOT NULL COMMENT '第几版',
    client_key VARCHAR(40) ${KEY_COL} NOT NULL COMMENT '网页生成，防止重复提交',
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    replaced_by INT UNSIGNED NULL,
    replaced_at DATETIME(3) NULL COMMENT '被新的一版换下的时间',
    active_project_id INT UNSIGNED GENERATED ALWAYS AS (IF(replaced_at IS NULL, project_id, NULL)) STORED,
    UNIQUE KEY uk_project_list_active (active_project_id),
    UNIQUE KEY uk_project_list_version (project_id, version),
    UNIQUE KEY uk_project_list_client (created_by, client_key),
    CONSTRAINT fk_project_list_project FOREIGN KEY (project_id) REFERENCES projects (id),
    CONSTRAINT fk_project_list_user FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='项目用料清单，一个项目只有一版在用'`,

  `CREATE TABLE project_list_items (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    list_id INT UNSIGNED NOT NULL,
    seq INT UNSIGNED NOT NULL,
    group_name VARCHAR(60) NOT NULL DEFAULT '' COMMENT '清单里的分组标题',
    material_id INT UNSIGNED NOT NULL COMMENT '对应物资库里的哪一种；领了多少按它算',
    name VARCHAR(100) NOT NULL COMMENT '清单上的写法',
    spec VARCHAR(150) NOT NULL DEFAULT '',
    stock_unit VARCHAR(10) NOT NULL,
    quantity DECIMAL(18,3) NOT NULL COMMENT '采购量（D40）',
    UNIQUE KEY uk_project_list_item (list_id, seq),
    KEY idx_project_list_item_material (material_id),
    CONSTRAINT ck_project_list_item CHECK (quantity > 0),
    CONSTRAINT fk_project_list_item FOREIGN KEY (list_id) REFERENCES project_lists (id),
    CONSTRAINT fk_project_list_item_material FOREIGN KEY (material_id) REFERENCES materials (id)
  ) ${TABLE_OPTS} COMMENT='项目用料清单里的材料'`,
];

export async function up(db: Kysely<any>): Promise<void> {
  for (const s of statements) await sql.raw(s).execute(db);
}
