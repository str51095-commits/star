#!/bin/bash
# 在服务器上给某人重置密码（管理员自己忘了密码、登不进系统时用）
# 平时给员工重置密码，直接在网页"员工管理"里点就行，不用这个。
#   sudo bash deploy/reset-password.sh
source "$(dirname "$0")/lib.sh"
need_root
need_env
dc exec app node dist/cli/reset-password.js
