# 备用：腾讯云镜像加速下载不到 goacme/lego 时，install.sh 用它从 GitHub 下载证书工具自己打包
FROM alpine:3
ARG LEGO_VERSION=5.10.3
ARG TARGETARCH
RUN arch="${TARGETARCH:-amd64}" \
 && wget -q -O /tmp/lego.tgz "https://github.com/go-acme/lego/releases/download/v${LEGO_VERSION}/lego_v${LEGO_VERSION}_linux_${arch}.tar.gz" \
 && tar -xzf /tmp/lego.tgz -C /usr/bin lego \
 && rm -f /tmp/lego.tgz \
 && lego --version
ENTRYPOINT ["/usr/bin/lego"]
