import { sql, type Kysely } from 'kysely';

// 第 4 个模块：微信推送排队

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
const KEY_COL = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';

const statements = [
  `CREATE TABLE notify_messages (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    event VARCHAR(20) NOT NULL COMMENT '事件：待审批、待付款等',
    user_id INT UNSIGNED NOT NULL COMMENT '发给谁',
    order_id INT UNSIGNED NULL COMMENT '关联单据',
    order_version INT UNSIGNED NULL COMMENT '发消息时是第几版，单据变了就不用再发',
    title VARCHAR(100) NOT NULL,
    content TEXT NOT NULL,
    content_hash CHAR(64) NOT NULL COMMENT '内容指纹：同样内容 1 小时最多 3 条',
    urgent TINYINT(1) NOT NULL DEFAULT 0 COMMENT '加急的夜里也发',
    dedupe_key VARCHAR(100) ${KEY_COL} NULL COMMENT '同一件事只提醒一次',
    status ENUM('queued','sending','sent','delivered','unconfirmed','failed','skipped') NOT NULL DEFAULT 'queued',
    attempts INT UNSIGNED NOT NULL DEFAULT 0,
    next_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '最早什么时候发',
    sent_at DATETIME(3) NULL,
    finished_at DATETIME(3) NULL,
    error VARCHAR(300) NULL,
    created_by INT UNSIGNED NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_notify_dedupe (dedupe_key),
    KEY idx_notify_queue (status, next_at),
    KEY idx_notify_hash (content_hash),
    CONSTRAINT fk_notify_user FOREIGN KEY (user_id) REFERENCES users (id),
    CONSTRAINT fk_notify_order FOREIGN KEY (order_id) REFERENCES purchase_orders (id)
  ) ${TABLE_OPTS} COMMENT='微信推送队列'`,

  `CREATE TABLE notify_attempts (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    message_id INT UNSIGNED NOT NULL,
    attempt_no INT UNSIGNED NOT NULL COMMENT '第几次发',
    callback_key VARCHAR(64) ${KEY_COL} NOT NULL COMMENT '回调地址里的随机码，别人猜不到',
    sent_at DATETIME(3) NOT NULL COMMENT '限速和每天条数按这个算',
    code VARCHAR(20) NULL COMMENT '对方返回码',
    short_code VARCHAR(100) NULL COMMENT '流水号',
    result ENUM('delivered','failed') NULL,
    error VARCHAR(300) NULL,
    finished_at DATETIME(3) NULL,
    UNIQUE KEY uk_attempt_key (callback_key),
    KEY idx_attempt_sent (sent_at),
    CONSTRAINT fk_attempt_message FOREIGN KEY (message_id) REFERENCES notify_messages (id)
  ) ${TABLE_OPTS} COMMENT='每次发送的记录'`,
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const s of statements) await sql.raw(s).execute(db);
}

export async function down(): Promise<void> {
  throw new Error('不支持回退');
}
