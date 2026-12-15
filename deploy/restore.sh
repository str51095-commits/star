#!/bin/bash
# 用备份文件恢复数据库（会用备份里的数据替换现在的全部数据！）
#   sudo bash deploy/restore.sh data/backups/procurement-20261216-030001.sql.gz
# 恢复前会先把现在的数据再备份一份，万一恢复错了还能退回来。
source "$(dirname "$0")/lib.sh"
need_root
need_env

file="${1:-}"
if [ -z "$file" ]; then
  echo "用法：sudo bash deploy/restore.sh 备份文件路径"
  echo "服务器上现有的备份："
  ls -lh data/backups/procurement-*.sql.gz 2>/dev/null || echo "（没有）"
  exit 1
fi
[ -f "$file" ] || file="data/backups/$file"
if [ ! -f "$file" ]; then
  red "找不到文件：$1"
  exit 1
fi
if ! gzip -t "$file" 2>/dev/null; then
  red "这个文件不完整或者不是备份文件（解压检查没通过）"
  exit 1
fi

echo "要恢复的备份：$file（$(du -h "$file" | cut -f1)）"
red "注意：恢复后，系统里现在的数据会被这份备份替换。备份之后新增的单据会丢失。"
a=$(ask "确定要恢复吗？请输入「恢复」两个字确认：")
if [ "$a" != "恢复" ]; then
  echo "已取消，什么都没改。"
  exit 0
fi

ROOT_PW=$(env_get MYSQL_ROOT_PASSWORD)

step "1/5 先备份一下现在的数据"
if dc ps --status running --services 2>/dev/null | grep -qx backup; then
  dc exec -T backup bash /scripts/backup-loop.sh now || yellow "现在的数据备份失败（数据库可能是空的），继续恢复"
else
  yellow "备份服务没在运行，跳过"
fi

step "2/5 暂停程序"
dc stop app worker backup

step "3/5 清空数据库并导入备份（数据多的话要几分钟）"
dc up -d mysql
for i in $(seq 1 60); do
  dc exec -T mysql mysqladmin ping -h 127.0.0.1 --silent >/dev/null 2>&1 && break
  sleep 2
done
dc exec -T -e MYSQL_PWD="$ROOT_PW" mysql mysql -uroot \
  -e "DROP DATABASE IF EXISTS procurement; CREATE DATABASE procurement CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;"
gzip -dc "$file" | dc exec -T -e MYSQL_PWD="$ROOT_PW" mysql mysql -uroot procurement
green "✓ 导入完成"

step "4/5 重新设置数据库账号权限"
dc run --rm migrate

step "5/5 重新启动程序"
dc up -d
if wait_app; then
  green "✓ 恢复完成，可以登录检查数据了"
else
  red "程序没有正常启动，请运行 sudo docker compose logs --tail 80 app 把输出发给我"
  exit 1
fi
