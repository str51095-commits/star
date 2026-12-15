import { sql, type Kysely } from 'kysely';

// 第 1 个模块：员工、角色、邀请码、登录设备、操作记录、系统设置、管理员提醒、备份记录

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';

const statements = [
  `CREATE TABLE users (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(50) NOT NULL COMMENT '姓名',
    phone VARCHAR(20) NOT NULL COMMENT '手机号，登录用',
    password_hash VARCHAR(100) NOT NULL COMMENT '加密后的密码',
    status ENUM('pending','active','disabled','rejected') NOT NULL DEFAULT 'pending' COMMENT '待审核/正常/已停用/已拒绝',
    push_mode ENUM('none','owner','friend') NOT NULL DEFAULT 'none' COMMENT '推送方式：不推送/PushPlus账号本人/好友令牌',
    pushplus_to_token VARCHAR(100) NULL COMMENT 'PushPlus 好友令牌',
    invite_id INT UNSIGNED NULL COMMENT '注册时用的邀请码',
    failed_login_count INT NOT NULL DEFAULT 0 COMMENT '连续输错密码次数',
    locked_until DATETIME(3) NULL COMMENT '锁定到',
    must_change_password TINYINT(1) NOT NULL DEFAULT 0 COMMENT '下次登录必须改密码（管理员重置后）',
    password_changed_at DATETIME(3) NULL,
    approved_by INT UNSIGNED NULL,
    approved_at DATETIME(3) NULL,
    rejected_by INT UNSIGNED NULL,
    rejected_at DATETIME(3) NULL,
    reject_reason VARCHAR(200) NULL,
    disabled_by INT UNSIGNED NULL,
    disabled_at DATETIME(3) NULL,
    disable_reason VARCHAR(200) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_users_phone (phone),
    KEY idx_users_status (status)
  ) ${TABLE_OPTS} COMMENT='员工'`,

  `CREATE TABLE user_roles (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    role ENUM('gm','buyer','finance','warehouse','admin') NOT NULL COMMENT '总经理/采购员/财务/仓管/管理员',
    granted_by INT UNSIGNED NULL,
    granted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    revoked_by INT UNSIGNED NULL,
    revoked_at DATETIME(3) NULL COMMENT '取消角色的时间；取消只做标记，不删除',
    active_flag TINYINT GENERATED ALWAYS AS (IF(revoked_at IS NULL, 1, NULL)) STORED,
    UNIQUE KEY uk_user_role_active (user_id, role, active_flag),
    KEY idx_user_roles_user (user_id),
    CONSTRAINT fk_user_roles_user FOREIGN KEY (user_id) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='员工角色，一人可多个'`,

  `CREATE TABLE invite_codes (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    code VARCHAR(64) NOT NULL,
    created_by INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    expires_at DATETIME(3) NOT NULL,
    revoked_by INT UNSIGNED NULL,
    revoked_at DATETIME(3) NULL,
    UNIQUE KEY uk_invite_code (code),
    CONSTRAINT fk_invite_creator FOREIGN KEY (created_by) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='注册邀请码'`,

  `CREATE TABLE sessions (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    token_hash CHAR(64) NOT NULL COMMENT '登录凭证的指纹，不存原文',
    user_agent VARCHAR(255) NULL,
    ip VARCHAR(64) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    last_active_at DATETIME(3) NOT NULL,
    expires_at DATETIME(3) NOT NULL,
    revoked_at DATETIME(3) NULL,
    revoke_reason VARCHAR(50) NULL,
    UNIQUE KEY uk_sessions_token (token_hash),
    KEY idx_sessions_user (user_id),
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id)
  ) ${TABLE_OPTS} COMMENT='登录设备'`,

  `CREATE TABLE operation_logs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    target_type VARCHAR(30) NOT NULL COMMENT '对象类型，如 user / invite / order',
    target_id VARCHAR(40) NOT NULL,
    action VARCHAR(50) NOT NULL,
    operator_id INT UNSIGNED NULL,
    from_status VARCHAR(30) NULL,
    to_status VARCHAR(30) NULL,
    detail JSON NULL,
    ip VARCHAR(64) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    KEY idx_oplog_target (target_type, target_id),
    KEY idx_oplog_created (created_at)
  ) ${TABLE_OPTS} COMMENT='操作记录，只追加'`,

  `CREATE TABLE settings (
    k VARCHAR(50) NOT NULL PRIMARY KEY,
    v TEXT NOT NULL,
    updated_by INT UNSIGNED NULL,
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
  ) ${TABLE_OPTS} COMMENT='系统设置'`,

  `CREATE TABLE system_alerts (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    type VARCHAR(40) NOT NULL,
    dedupe_key VARCHAR(100) NOT NULL COMMENT '同一件事只保留一条未处理的提醒',
    title VARCHAR(200) NOT NULL,
    detail TEXT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    last_seen_at DATETIME(3) NOT NULL,
    resolved_at DATETIME(3) NULL,
    resolved_by INT UNSIGNED NULL,
    active_flag TINYINT GENERATED ALWAYS AS (IF(resolved_at IS NULL, 1, NULL)) STORED,
    UNIQUE KEY uk_alert_active (dedupe_key, active_flag)
  ) ${TABLE_OPTS} COMMENT='管理员提醒'`,

  `CREATE TABLE backup_runs (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    file_name VARCHAR(100) NOT NULL,
    file_size BIGINT UNSIGNED NOT NULL,
    file_time DATETIME(3) NOT NULL COMMENT '备份文件生成时间',
    status ENUM('uploaded','failed','local_only') NOT NULL COMMENT '已上传COS/上传失败/只在服务器本地',
    cos_key VARCHAR(200) NULL,
    error VARCHAR(500) NULL,
    attempts INT NOT NULL DEFAULT 0,
    uploaded_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_backup_file (file_name)
  ) ${TABLE_OPTS} COMMENT='数据库备份记录'`,
];

export async function up(db: Kysely<any>): Promise<void> {
  for (const s of statements) {
    await sql.raw(s).execute(db);
  }
  const now = new Date();
  await db
    .insertInto('settings')
    .values([
      { k: 'company_name', v: '宁夏星昊光电', updated_at: now },
      { k: 'price_alert_pct', v: '10', updated_at: now },
      { k: 'push_daily_limit', v: '150', updated_at: now },
      { k: 'installed_at', v: now.toISOString(), updated_at: now },
    ])
    .execute();
}

export async function down(): Promise<void> {
  // 不提供回退：重要数据只能作废，不能删除。
  throw new Error('不支持回退迁移');
}
