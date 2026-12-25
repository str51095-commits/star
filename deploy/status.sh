#!/bin/bash
# 查看采购系统运行情况（出问题时运行这个，把输出发给我）
#   sudo bash deploy/status.sh
source "$(dirname "$0")/lib.sh"
need_root
need_env

step "各个服务"
dc ps -a

step "HTTPS 证书"
if [ -s data/certs/server.crt ]; then
  openssl x509 -in data/certs/server.crt -noout -subject -enddate 2>/dev/null | sed 's/notAfter=/到期时间（UTC）：/'
else
  yellow "还没有证书。最近的申请记录："
  dc logs --tail 15 cert 2>/dev/null || true
fi

step "最近的备份"
ls -lh data/backups/procurement-*.sql.gz 2>/dev/null | tail -n 5 || yellow "还没有备份"

step "COS"
if [ -n "$(env_get COS_BACKUP_BUCKET)" ]; then
  echo "备份存储桶：$(env_get COS_BACKUP_BUCKET)（地域 $(env_get COS_REGION)）"
else
  yellow "还没设置 COS：sudo bash deploy/config-cos.sh"
fi

step "微信推送"
if [ -n "$(env_get PUSHPLUS_TOKEN)" ]; then
  echo "已设置 PushPlus 消息令牌"
else
  yellow "还没设置：sudo bash deploy/config-push.sh"
fi

step "服务器资源"
free -h | head -n 2
df -h "$XH_DIR" | tail -n 1
docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' 2>/dev/null | grep -E 'NAME|procurement' || true

step "程序最近的错误"
dc logs --since 24h app worker 2>/dev/null | grep -E '"level":(50|60)' | tail -n 10 || true
echo "（没有输出说明最近 24 小时没有错误）"
