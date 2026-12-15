#!/bin/sh
# 自动申请、续期 HTTPS 证书（在 cert 容器里一直运行）
# Let's Encrypt 给 IP 地址发的证书有效期约 6 天，lego 会在剩一半左右时自动续期。
# 每 6 小时检查一次；失败了 15 分钟后重试（Let's Encrypt 每小时最多允许失败 5 次）。
set -u

LEGO="$(command -v lego || echo /lego)"
LEGO_PATH=/data/lego
SRC_CRT="$LEGO_PATH/certificates/procurement.crt"
SRC_KEY="$LEGO_PATH/certificates/procurement.key"
DST_CRT=/certs/server.crt
DST_KEY=/certs/server.key

log() { echo "[证书 $(date -u -d @$(( $(date +%s) + 28800 )) '+%m-%d %H:%M' 2>/dev/null || date '+%m-%d %H:%M')] $*"; }

if [ "${CERT_MODE:-letsencrypt}" = "off" ]; then
  log "CERT_MODE=off：不自动申请证书（测试用，或者证书由你自己放到 data/certs）"
  while true; do sleep 3600; done
fi

if [ -z "${PUBLIC_IP:-}" ]; then
  log "没有设置公网 IP（.env 里的 PUBLIC_IP），无法申请证书"
  while true; do sleep 3600; done
fi

mkdir -p "$LEGO_PATH" /certs /var/www/acme/.well-known/acme-challenge

# 把 lego 的证书复制给 nginx 用（先写临时文件再改名，nginx 不会读到一半的文件）
install_cert() {
  [ -s "$SRC_CRT" ] && [ -s "$SRC_KEY" ] || return 1
  if [ -s "$DST_CRT" ] && cmp -s "$SRC_CRT" "$DST_CRT" && cmp -s "$SRC_KEY" "$DST_KEY"; then
    return 0
  fi
  cp "$SRC_KEY" "$DST_KEY.tmp" && chmod 600 "$DST_KEY.tmp" && mv -f "$DST_KEY.tmp" "$DST_KEY"
  cp "$SRC_CRT" "$DST_CRT.tmp" && chmod 644 "$DST_CRT.tmp" && mv -f "$DST_CRT.tmp" "$DST_CRT"
  log "新证书已就位，nginx 一分钟内自动换上"
}

# 刚启动时，nginx 也要先准备好验证用的地址
sleep 20

fails=0
while true; do
  log "检查证书（IP：$PUBLIC_IP）"
  if "$LEGO" run \
      --accept-tos \
      --server "${ACME_SERVER:-https://acme-v02.api.letsencrypt.org/directory}" \
      --path "$LEGO_PATH" \
      --domains "$PUBLIC_IP" \
      --cert.name procurement \
      --force-cert-domains \
      --key-type ec384 \
      --profile shortlived \
      --http \
      --http.webroot /var/www/acme; then
    install_cert
    fails=0
    sleep 21600
  else
    fails=$((fails + 1))
    # 原来的证书还在的话继续用着
    install_cert || true
    log "这次没成功（第 $fails 次）。常见原因：腾讯云防火墙没开 80 端口。15 分钟后重试"
    sleep 900
  fi
done
