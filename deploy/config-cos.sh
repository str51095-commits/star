#!/bin/bash
# 填写腾讯云 COS 设置（存附件和数据库备份），填完自动检查能不能用
#   sudo bash deploy/config-cos.sh
# 密钥只保存在这台服务器的 .env 里，输入时不显示。
source "$(dirname "$0")/lib.sh"
need_root
need_env

echo "需要准备（部署指南第 7 步教你在腾讯云控制台创建）："
echo "  - 子用户的 SecretId 和 SecretKey"
echo "  - 两个私有存储桶的名称，例如 xh-backup-1250000000、xh-files-1250000000"
echo

region_default=$(curl -fsS --max-time 3 http://metadata.tencentyun.com/latest/meta-data/placement/region 2>/dev/null || true)
[ -z "$region_default" ] && region_default=$(env_get COS_REGION)

cur_id=$(env_get COS_SECRET_ID)
id=$(ask "SecretId${cur_id:+（直接回车保持原来的 ${cur_id:0:6}…）}：")
[ -z "$id" ] && id="$cur_id"
key=$(ask_secret "SecretKey（输入时不显示${cur_id:+，直接回车保持原来的}）：")
[ -z "$key" ] && key=$(env_get COS_SECRET_KEY)
region=$(ask "存储桶所在地域${region_default:+（直接回车用 $region_default，和服务器同一地域，走内网不花流量费）}：")
[ -z "$region" ] && region="$region_default"
cur_b=$(env_get COS_BACKUP_BUCKET)
bb=$(ask "备份存储桶名称${cur_b:+（直接回车保持 $cur_b）}：")
[ -z "$bb" ] && bb="$cur_b"
cur_f=$(env_get COS_FILES_BUCKET)
fb=$(ask "附件存储桶名称${cur_f:+（直接回车保持 $cur_f）}：")
[ -z "$fb" ] && fb="$cur_f"

if [ -z "$id" ] || [ -z "$key" ] || [ -z "$region" ] || [ -z "$bb" ]; then
  red "SecretId、SecretKey、地域、备份存储桶都必须填。没有保存，请重新运行。"
  exit 1
fi
for v in "$id" "$key" "$region" "$bb" "$fb"; do
  if [[ "$v" =~ [[:space:]\"\'\$\#] ]]; then
    red "填写的内容里有空格或特殊符号，可能复制多了。没有保存，请重新运行。"
    exit 1
  fi
done

env_set COS_SECRET_ID "$id"
env_set COS_SECRET_KEY "$key"
env_set COS_REGION "$region"
env_set COS_BACKUP_BUCKET "$bb"
env_set COS_FILES_BUCKET "$fb"
green "✓ 已保存到 .env"

step "检查 COS 能不能用"
ok=
if dc run --rm --no-deps worker node dist/cli/check-cos.js; then
  ok=1
  green "✓ COS 设置正确"
else
  red "COS 检查没通过，请按上面的提示改正后重新运行这个脚本"
fi

step "让程序用上新设置"
dc up -d app worker
if [ -n "$ok" ]; then
  green "✓ 完成。已有的备份 10 分钟内会自动上传到备份存储桶。"
else
  red "设置已经保存，但是还不能用。请按上面的提示改正后重新运行。"
  exit 1
fi
