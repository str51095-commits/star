#!/bin/bash
# 更新采购系统到最新版本（数据和密码不受影响）
#   sudo bash deploy/update.sh                 从 GitHub 下载最新代码
#   sudo bash deploy/update.sh /root/star.tar.gz   用你上传到服务器的代码包
source "$(dirname "$0")/lib.sh"
need_root
need_env

SRC_URL="${XH_SOURCE_URL:-https://github.com/str51095-commits/star/archive/refs/heads/claude/new-session-k7fr1v.tar.gz}"
SRC_URL2="${XH_SOURCE_URL2:-https://codeload.github.com/str51095-commits/star/tar.gz/refs/heads/claude/new-session-k7fr1v}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

step "1/5 获取新版本代码"
if [ $# -ge 1 ]; then
  cp "$1" "$tmp/src.tar.gz"
else
  # 国内连 GitHub 时好时坏：卡住 20 秒就断开重来，两个官方地址轮流试
  ok=0
  for i in $(seq 1 10); do
    url="$SRC_URL"
    if [ $((i % 2)) -eq 0 ]; then url="$SRC_URL2"; fi
    echo "第 $i 次下载……"
    if curl -fsSL --connect-timeout 15 --speed-limit 1000 --speed-time 20 --max-time 300 -o "$tmp/src.tar.gz" "$url" \
      && gzip -t "$tmp/src.tar.gz" 2>/dev/null; then
      ok=1
      break
    fi
    sleep 3
  done
  if [ $ok -ne 1 ]; then
    red "试了 10 次都没从 GitHub 下载成功。系统没有任何改动，可以照常使用。"
    echo "可以过一会儿再运行，或者把代码包上传到服务器，然后运行："
    echo "  sudo bash deploy/update.sh 上传的文件路径"
    exit 1
  fi
fi
mkdir "$tmp/src"
tar -xzf "$tmp/src.tar.gz" -C "$tmp/src"
top=$(find "$tmp/src" -mindepth 1 -maxdepth 1 -type d | head -n 1)
if [ ! -f "$top/docker-compose.yml" ] || [ ! -f "$top/deploy/install.sh" ]; then
  red "代码包内容不对（找不到 docker-compose.yml）"
  exit 1
fi
green "✓ 已获取"

step "2/5 更新前先备份数据库"
bash deploy/backup-now.sh || yellow "备份失败，继续更新（更新不会删除数据）"

step "3/5 替换程序文件（保留 .env 和 data 目录）"
command -v rsync >/dev/null 2>&1 || apt-get install -y rsync >/dev/null
rsync -a --delete --exclude '/.env' --exclude '/data/' "$top/" "$XH_DIR/"
chmod 755 data/certs data/acme-webroot 2>/dev/null || true
green "✓ 已替换"

step "4/5 重新构建程序"
if ! dc build app; then
  red "新版本构建失败，还没有换上去。现在运行的仍然是原来的版本，可以照常使用。"
  red "多半是下载慢或断网，可以过一会儿再运行一次；还不行就把上面的输出发给我。"
  exit 1
fi

step "5/5 重启服务"
dc up -d --remove-orphans
if wait_app; then
  # 上一版的安装文件用不着了，删掉省硬盘。只删本系统的，服务器上别的程序不动
  docker image prune -f --filter label=com.docker.compose.project=procurement >/dev/null 2>&1 || true
  green "✓ 更新完成"
  dc ps
else
  red "更新后程序没有正常启动。请运行下面的命令，把输出发给我："
  echo "  cd $XH_DIR && sudo docker compose logs --tail 80 migrate app"
  exit 1
fi
