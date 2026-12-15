#!/bin/bash
# 立刻备份一次数据库（更新系统前会自动调用）
#   sudo bash deploy/backup-now.sh
source "$(dirname "$0")/lib.sh"
need_root
need_env
dc exec -T backup bash /scripts/backup-loop.sh now
echo "备份文件在：$XH_DIR/data/backups"
ls -lh data/backups | tail -n 5
if [ -n "$(env_get COS_BACKUP_BUCKET)" ]; then
  echo "10 分钟内会自动上传到腾讯云 COS"
fi
