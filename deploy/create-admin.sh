#!/bin/bash
# 创建第一个管理员（安装时会自动问；以后只有在系统里一个管理员都没有时才用得上）
#   sudo bash deploy/create-admin.sh
source "$(dirname "$0")/lib.sh"
need_root
need_env
dc exec app node dist/cli/init-admin.js
