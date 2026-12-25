#!/bin/bash
# 填写微信推送（PushPlus）的消息令牌
#   sudo bash deploy/config-push.sh
# 令牌只保存在这台服务器的 .env 里，输入时不显示。
source "$(dirname "$0")/lib.sh"
need_root
need_env

echo "需要准备：在 PushPlus 里给采购系统单独建的「消息令牌」（不要用「用户令牌」）。"
echo

cur=$(env_get PUSHPLUS_TOKEN)
token=$(ask_secret "粘贴消息令牌，然后回车（输入时不显示${cur:+，直接回车保持原来的}）：")
token=$(printf '%s' "$token" | tr -d '[:space:]')
[ -z "$token" ] && token="$cur"
if ! [[ "$token" =~ ^[A-Za-z0-9_-]{16,100}$ ]]; then
  red "令牌不对：应该是一串字母和数字，可能没复制全，或者多复制了别的内容。没有保存，请重新运行。"
  exit 1
fi

env_set PUSHPLUS_TOKEN "$token"
green "✓ 已保存到 .env（一共 ${#token} 位，最后 4 位是 ${token: -4}，请核对）"

step "让程序用上新设置"
dc up -d worker
green "✓ 完成。接着在网页的「员工管理」里给每个人设置推送方式，再点「发送测试消息」。"
