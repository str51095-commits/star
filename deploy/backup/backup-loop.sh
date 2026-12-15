#!/bin/bash
# 每天定时备份数据库（在 backup 容器里一直运行）
#   - 文件放在 data/backups，名字像 procurement-20261216-030001.sql.gz（北京时间）
#   - 本地保留 KEEP_DAYS 天（默认 7 天）；上传到腾讯云 COS 由 worker 负责
#   - 手动立刻备份：bash deploy/backup-now.sh
set -uo pipefail

BACKUP_DIR=/backups
HOUR="${BACKUP_HOUR:-3}"
KEEP_DAYS="${KEEP_DAYS:-7}"
APP_UID="${APP_UID:-1000}"

beijing() { date -u -d "@$(( $(date +%s) + 28800 ))" "$@"; }
log() { echo "[备份 $(beijing '+%m-%d %H:%M')] $*"; }

# 数据库密码写进只有自己能读的临时文件，不出现在进程列表里
CNF=$(mktemp)
chmod 600 "$CNF"
cat > "$CNF" <<CNF
[client]
user=${DB_BACKUP_USER}
password=${DB_BACKUP_PASSWORD}
host=${DB_HOST:-mysql}
default-character-set=utf8mb4
CNF

mkdir -p "$BACKUP_DIR"
chown "$APP_UID:$APP_UID" "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

do_backup() {
  local name tmp
  name="procurement-$(beijing '+%Y%m%d-%H%M%S').sql.gz"
  tmp="$BACKUP_DIR/.${name}.part"
  log "开始备份 → $name"
  if mysqldump --defaults-extra-file="$CNF" \
      --single-transaction --quick --no-tablespaces --hex-blob \
      --set-gtid-purged=OFF --skip-lock-tables \
      "${DB_NAME:-procurement}" | gzip -6 > "$tmp" \
     && [ "$(gzip -dc "$tmp" | tail -c 200 | grep -c 'Dump completed')" -ge 1 ]; then
    chown "$APP_UID:$APP_UID" "$tmp"
    chmod 600 "$tmp"
    mv -f "$tmp" "$BACKUP_DIR/$name"
    log "备份完成：$name（$(du -h "$BACKUP_DIR/$name" | cut -f1)）"
  else
    rm -f "$tmp"
    log "备份失败！请运行 docker compose logs backup 查看原因"
    return 1
  fi
  # 清理本地旧备份（COS 上的由 COS 自己按 30 天清理）
  find "$BACKUP_DIR" -maxdepth 1 -name 'procurement-*.sql.gz' -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/[备份] 删除旧文件 /'
  return 0
}

if [ "${1:-}" = "now" ]; then
  do_backup
  exit $?
fi

# 等数据库完全准备好
for i in $(seq 1 60); do
  mysqladmin --defaults-extra-file="$CNF" ping --silent >/dev/null 2>&1 && break
  sleep 5
done

# 第一次安装时还没有任何备份：先做一份，方便马上检查备份是否正常
if ! ls "$BACKUP_DIR"/procurement-*.sql.gz >/dev/null 2>&1; then
  do_backup
fi

log "每天北京时间 ${HOUR} 点自动备份"
last_day=""
while true; do
  today=$(beijing '+%Y%m%d')
  hour=$((10#$(beijing '+%H')))
  if [ "$hour" -eq "$HOUR" ] && [ "$today" != "$last_day" ]; then
    if do_backup; then
      last_day="$today"
    else
      sleep 600   # 失败了 10 分钟后在同一个小时里再试
      continue
    fi
  fi
  sleep 60
done
