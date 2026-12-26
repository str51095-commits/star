#!/bin/bash
# 正式使用前，清空测试时录的单据和库存（只能做一次）
#   sudo bash deploy/clear-test-data.sh         只看会清空什么，不改动
#   sudo bash deploy/clear-test-data.sh --yes   先备份，再清空
# 员工账号、推送设置、供应商、物资、历史价格、项目都保留。
source "$(dirname "$0")/lib.sh"
need_root
need_env

clear_cli() { dc --progress quiet run --rm -T --no-deps migrate node dist/cli/clear-test-data.js "$@" </dev/null 2>&1; }

if [ "${1:-}" != "--yes" ]; then
  clear_cli
  exit $?
fi

# 先看一眼能不能做：已经清过的、对不上的，不用停下系统
if ! out=$(clear_cli); then
  echo "$out"
  exit 1
fi

restart() {
  dc --progress quiet up -d >/dev/null 2>&1 || true
  if wait_app; then
    green "✓ 系统已经重新打开"
  else
    red "程序没有正常启动。请运行：cd $XH_DIR && sudo docker compose logs --tail 80 app，把输出发给我"
    return 1
  fi
}

step "1/4 暂停网页（大约一分钟）"
trap restart EXIT
dc --progress quiet stop app worker >/dev/null 2>&1
green "✓ 已暂停"

step "2/4 备份现在的数据"
if ! dc exec -T backup bash /scripts/backup-loop.sh now </dev/null; then
  red "备份失败，所以没有清空，数据都还在。请截图发给我。"
  exit 1
fi
last=$(ls -t data/backups/procurement-*.sql.gz | sed -n 1p)
# 换个名字单独留一份，不会被 7 天的自动清理删掉
keep="data/backups/before-launch-${last##*/procurement-}"
cp -p "$last" "$keep"
green "✓ 已备份：$keep"

step "3/4 清空测试数据"
if ! clear_cli --yes; then
  red "没有清空成功，数据都还在。请截图发给我。"
  exit 1
fi

step "4/4 重新打开网页"
trap - EXIT
restart
green "✓ 全部完成，可以正式使用了"
