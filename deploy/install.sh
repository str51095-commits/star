#!/bin/bash
# ==============================================================
#  采购系统 第一次安装
#  在哪里运行：腾讯云服务器上，代码目录 /opt/procurement 里
#  怎么运行：  sudo bash deploy/install.sh
#  会做什么：  安装 Docker → 生成随机密码 → 构建程序 → 启动全部服务
#              → 申请 HTTPS 证书 → 创建第一个管理员
#  不会碰：    光伏平台（8000 端口）和服务器上其他程序
#  可以重复运行：已经生成的密码不会被覆盖
# ==============================================================
source "$(dirname "$0")/lib.sh"
need_root

IMAGES=(mysql:8.4 nginx:stable-alpine goacme/lego:v5.10.3 node:24-bookworm-slim)

step "1/8 检查服务器"
if [ ! -f /etc/os-release ] || ! grep -qiE 'ubuntu|debian' /etc/os-release; then
  red "这个脚本只支持 Ubuntu / Debian 系统。请把系统版本告诉我。"
  exit 1
fi
. /etc/os-release
echo "系统：$PRETTY_NAME"
echo "安装位置：$XH_DIR"
mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
disk_gb=$(df -BG --output=avail "$XH_DIR" | tail -n 1 | tr -dc '0-9')
echo "内存：${mem_mb} MB；剩余磁盘：${disk_gb} GB"
if [ "${disk_gb:-0}" -lt 5 ]; then
  red "磁盘剩余不到 5 GB，装不下。请先清理磁盘或扩容。"
  exit 1
fi
if [ "${mem_mb:-0}" -lt 1800 ]; then
  yellow "提示：内存不到 2GB，系统可能会比较慢。"
fi

# 80 / 443 端口不能被别的程序占着（我们自己的 nginx 除外）
busy=$(ss -ltnpH '( sport = :80 or sport = :443 )' 2>/dev/null | grep -v -E 'docker-proxy' || true)
if [ -n "$busy" ]; then
  red "80 或 443 端口已经被别的程序占用了："
  echo "$busy"
  red "采购系统需要这两个端口。请把上面的输出发给我，我告诉你怎么处理。"
  exit 1
fi
green "✓ 服务器检查通过"

step "2/8 安装 Docker（已经装过就跳过）"
if [ -n "${XH_SKIP_DOCKER_SETUP:-}" ]; then
  echo "（测试模式：跳过 Docker 安装和设置）"
elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  echo "已经有 Docker：$(docker --version)"
else
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  if ! command -v docker >/dev/null 2>&1; then
    apt-get install -y docker.io || true
  fi
  if ! docker compose version >/dev/null 2>&1; then
    apt-get install -y docker-compose-v2 || apt-get install -y docker-compose-plugin || true
  fi
  if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
    yellow "系统自带的软件源里没有合适的 Docker，改用腾讯云的 Docker 软件源安装"
    apt-get install -y ca-certificates curl gnupg
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://mirrors.cloud.tencent.com/docker-ce/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://mirrors.cloud.tencent.com/docker-ce/linux/${ID} ${VERSION_CODENAME} stable" \
      > /etc/apt/sources.list.d/docker.list
    apt-get update -y
    if command -v docker >/dev/null 2>&1; then
      apt-get install -y docker-compose-plugin
    else
      apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
    fi
  fi
  systemctl enable --now docker
  docker compose version >/dev/null 2>&1 || { red "Docker 安装失败，请把上面的输出发给我"; exit 1; }
fi
if [ -z "${XH_SKIP_DOCKER_SETUP:-}" ]; then
  systemctl enable docker >/dev/null 2>&1 || true
  # 构建程序要用到 buildx
  if ! docker buildx version >/dev/null 2>&1; then
    apt-get install -y docker-buildx >/dev/null 2>&1 || apt-get install -y docker-buildx-plugin >/dev/null 2>&1 || true
  fi
fi
green "✓ $(docker --version)；$(docker compose version)"

step "3/8 设置 Docker 镜像加速（腾讯云内网）"
[ -n "${XH_SKIP_DOCKER_SETUP:-}" ] || python3 - <<'PY'
import json, os, subprocess
path = '/etc/docker/daemon.json'
mirror = 'https://mirror.ccs.tencentyun.com'
cfg = {}
if os.path.exists(path):
    try:
        cfg = json.load(open(path))
    except Exception:
        print('daemon.json 格式不对，不修改它')
        raise SystemExit(0)
changed = False
mirrors = cfg.get('registry-mirrors', [])
if mirror not in mirrors:
    cfg['registry-mirrors'] = mirrors + [mirror]
    changed = True
if 'log-opts' not in cfg and cfg.get('log-driver', 'json-file') == 'json-file':
    cfg['log-driver'] = 'json-file'
    cfg['log-opts'] = {'max-size': '10m', 'max-file': '3'}
    changed = True
if changed:
    os.makedirs('/etc/docker', exist_ok=True)
    json.dump(cfg, open(path, 'w'), indent=2)
    subprocess.run(['systemctl', 'restart', 'docker'], check=True)
    print('已设置镜像加速，Docker 已重启')
else:
    print('镜像加速已经设置过')
PY
green "✓ 完成"

step "4/8 生成配置文件 .env（随机密码，只保存在这台服务器上）"
if [ -f .env ]; then
  echo ".env 已经存在，保留原来的密码不变"
else
  ip=$(curl -fsS --max-time 3 http://metadata.tencentyun.com/latest/meta-data/public-ipv4 2>/dev/null || true)
  tries=0
  while true; do
    tries=$((tries + 1))
    if [ $tries -gt 5 ]; then red "没有得到正确的 IP，安装停止"; exit 1; fi
    if [ -n "$ip" ]; then
      a=$(ask "检测到这台服务器的公网 IP 是 $ip ，对吗？直接回车表示对；不对就输入正确的 IP：")
      [ -n "$a" ] && ip="$a"
    else
      ip=$(ask "请输入这台服务器的公网 IP（在腾讯云控制台的服务器详情里能看到）：")
    fi
    if [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then break; fi
    red "IP 格式不对，例如 1.2.3.4"
    ip=""
  done
  old_umask=$(umask)
  umask 077
  cat > .env <<ENV
# 采购系统配置。由 install.sh 自动生成于 $(date '+%Y-%m-%d %H:%M')
# !!! 这里的密码只在这台服务器上，不要发给任何人，也不要上传到网上 !!!

# 服务器公网 IP（证书就是给这个 IP 申请的；IP 变了要改这里）
PUBLIC_IP=$ip

# 数据库密码（随机生成，平时用不到）
MYSQL_ROOT_PASSWORD=$(openssl rand -hex 24)
DB_APP_PASSWORD=$(openssl rand -hex 24)
DB_BACKUP_PASSWORD=$(openssl rand -hex 24)

# 银行账号加密密钥。!!! 请抄一份保存在安全的地方 !!!
# 服务器坏了、要用备份恢复数据时，没有它就看不到银行账号。
DATA_ENCRYPTION_KEY=$(openssl rand -base64 32)

# 腾讯云 COS（存附件和备份）。用 sudo bash deploy/config-cos.sh 填写，不用手改
COS_SECRET_ID=
COS_SECRET_KEY=
COS_REGION=
COS_BACKUP_BUCKET=
COS_FILES_BUCKET=

# 微信推送（PushPlus 消息令牌）。用 sudo bash deploy/config-push.sh 填写，不用手改
PUSHPLUS_TOKEN=

# 其他（一般不用改）
CERT_MODE=${XH_CERT_MODE:-letsencrypt}
BACKUP_HOUR=3
BACKUP_KEEP_DAYS=7
NPM_REGISTRY=${XH_NPM_REGISTRY:-https://registry.npmmirror.com}
ENV
  chmod 600 .env
  umask "$old_umask"
  green "✓ 已生成 .env（只有管理员能读）"
fi

mkdir -p data/mysql data/backups data/certs data/lego data/acme-webroot
chmod 700 data data/lego
# 证书和验证文件要让 nginx、后台任务能读
chmod 755 data/certs data/acme-webroot
chown 1000:1000 data/backups && chmod 700 data/backups

step "5/8 下载基础镜像（第一次比较慢，请耐心等几分钟）"
for img in "${IMAGES[@]}"; do
  ok=0
  for try in 1 2 3; do
    if docker pull -q "$img" >/dev/null; then ok=1; break; fi
    yellow "下载 $img 失败，10 秒后重试（第 $try 次）"
    sleep 10
  done
  if [ $ok -eq 1 ]; then
    echo "✓ $img"
  elif [ "$img" = "goacme/lego:v5.10.3" ]; then
    yellow "证书工具镜像下载不了，改为从 GitHub 下载证书工具自己打包"
    docker build -t goacme/lego:v5.10.3 -f deploy/lego-fallback.Dockerfile deploy
  else
    red "下载 $img 失败。请把上面的输出发给我。"
    exit 1
  fi
done

step "6/8 构建采购系统程序（第一次大约 3～10 分钟）"
dc build app
green "✓ 构建完成"

step "7/8 启动全部服务"
if ! dc up -d; then
  red "启动失败。请把下面的输出发给我："
  dc ps -a || true
  dc logs --tail 60 mysql migrate || true
  exit 1
fi
echo "等程序启动……"
if wait_app; then
  green "✓ 程序已启动"
else
  red "程序 3 分钟内没有启动好。请运行下面的命令，把输出发给我："
  echo "  cd $XH_DIR && sudo docker compose ps && sudo docker compose logs --tail 80 migrate app"
  exit 1
fi
dc ps

step "8/8 申请 HTTPS 证书（一般 1～3 分钟）"
PUBLIC_IP=$(env_get PUBLIC_IP)
got=0
if [ "$(env_get CERT_MODE)" = "off" ]; then
  yellow "CERT_MODE=off，跳过证书申请"
else
  for i in $(seq 1 60); do
    if [ -s data/certs/server.crt ]; then got=1; break; fi
    sleep 5
  done
  if [ $got -eq 1 ]; then
    sleep 65   # 等 nginx 换上证书
    green "✓ 证书申请成功"
  else
    yellow "5 分钟内还没申请到证书。最常见的原因是腾讯云防火墙没有开放 80 端口。"
    yellow "开放以后不用重装，系统每 15 分钟自动再试一次。查看进度：sudo docker compose logs --tail 30 cert"
  fi
fi

echo
green "================ 安装完成 ================"
echo "访问地址：https://$PUBLIC_IP"
echo
a=$(ask "现在创建第一个管理员账号吗？[Y/n] ")
if [ -z "$a" ] || [[ "$a" =~ ^[Yy] ]]; then
  bash deploy/create-admin.sh || true
fi
echo
yellow "还剩几件事（部署说明里有详细步骤）："
echo "  1. 把 .env 里的 DATA_ENCRYPTION_KEY 抄下来保存好：sudo grep DATA_ENCRYPTION_KEY $XH_DIR/.env"
echo "  2. 设置腾讯云 COS（备份上传）：sudo bash deploy/config-cos.sh"
echo "  3. 用手机微信打开 https://$PUBLIC_IP 登录试试"
