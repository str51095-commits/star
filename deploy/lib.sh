#!/bin/bash
# 部署脚本共用的小工具（被其他脚本引用，不用单独运行）
set -euo pipefail

XH_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$XH_DIR"

green()  { printf '\033[32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }
red()    { printf '\033[31m%s\033[0m\n' "$*" >&2; }
step()   { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }

need_root() {
  if [ "$(id -u)" -ne 0 ]; then
    red "请用管理员身份运行：在命令前面加 sudo，例如  sudo bash $0"
    exit 1
  fi
}

need_env() {
  if [ ! -f "$XH_DIR/.env" ]; then
    red "还没有安装。请先运行：sudo bash deploy/install.sh"
    exit 1
  fi
}

# 能不能直接从键盘读（有的环境没有终端）
has_tty() { { : < /dev/tty; } 2>/dev/null; }

# 从键盘读一行（脚本是通过管道运行时也能正常提问）
ask() {
  local prompt="$1" answer=""
  if has_tty; then
    read -r -p "$prompt" answer < /dev/tty || true
  else
    read -r -p "$prompt" answer || true
  fi
  printf '%s' "$answer"
}

ask_secret() {
  local prompt="$1" answer=""
  if has_tty; then
    read -r -s -p "$prompt" answer < /dev/tty || true
  else
    read -r -s -p "$prompt" answer || true
  fi
  echo >&2
  printf '%s' "$answer"
}

env_get() {
  grep -E "^$1=" "$XH_DIR/.env" 2>/dev/null | tail -n 1 | cut -d= -f2- || true
}

# 修改 .env 里的一项（没有就加上），文件权限保持只有管理员能读
env_set() {
  python3 - "$XH_DIR/.env" "$1" "$2" <<'PY'
import os, sys
path, key, val = sys.argv[1], sys.argv[2], sys.argv[3]
lines = open(path, encoding='utf-8').read().splitlines() if os.path.exists(path) else []
out, done = [], False
for line in lines:
    if line.startswith(key + '='):
        if not done:
            out.append(f'{key}={val}')
            done = True
    else:
        out.append(line)
if not done:
    out.append(f'{key}={val}')
tmp = path + '.tmp'
with open(tmp, 'w', encoding='utf-8') as f:
    f.write('\n'.join(out) + '\n')
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
}

dc() { docker compose "$@"; }

# 等程序启动好（最多 3 分钟）
wait_app() {
  local i
  for i in $(seq 1 90); do
    if dc exec -T app node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" </dev/null >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}
