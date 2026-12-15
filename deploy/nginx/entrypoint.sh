#!/bin/sh
# 对外大门的启动脚本：
#   还没有证书 → 用 http.conf（只显示"正在准备"页面，并让 Let's Encrypt 验证）
#   有了证书   → 用 https.conf（正常使用，http 自动跳到 https）
# 之后每分钟看一次证书有没有换新，换了就让 nginx 重新加载，不中断访问。
set -eu

CERT=/certs/server.crt
KEY=/certs/server.key
CONF=/etc/nginx/conf.d/default.conf

fingerprint() {
  if [ -s "$CERT" ] && [ -s "$KEY" ]; then
    cat "$CERT" "$KEY" | md5sum | cut -d' ' -f1
  else
    echo none
  fi
}

choose() {
  if [ "$(fingerprint)" = none ]; then
    cp /etc/nginx/xh/http.conf "$CONF"
    echo "[nginx] 还没有 HTTPS 证书，先用临时页面"
  else
    cp /etc/nginx/xh/https.conf "$CONF"
    echo "[nginx] 使用 HTTPS 证书"
  fi
}

rm -f /etc/nginx/conf.d/*.conf
choose
nginx -t

(
  last="$(fingerprint)"
  while sleep 60; do
    now="$(fingerprint)"
    if [ "$now" != "$last" ]; then
      choose
      if nginx -t 2>/dev/null; then
        nginx -s reload
        echo "[nginx] 证书有变化，已重新加载"
        last="$now"
      else
        echo "[nginx] 新证书检查没通过，继续用原来的设置"
      fi
    fi
  done
) &

exec nginx -g 'daemon off;'
