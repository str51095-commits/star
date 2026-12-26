# 采购系统程序镜像：先编译网页和后端，再装进一个干净的运行环境
# 在服务器上由 docker compose 自动构建，不用手动运行

ARG NODE_IMAGE=node:24-bookworm-slim

# ---- 第 1 步：编译网页（手机和电脑看到的页面）----
FROM ${NODE_IMAGE} AS web
ARG NPM_REGISTRY=https://registry.npmmirror.com
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund --registry=${NPM_REGISTRY}
COPY web/ ./
RUN npm run build

# ---- 第 2 步：编译后端程序 ----
FROM ${NODE_IMAGE} AS server
ARG NPM_REGISTRY=https://registry.npmmirror.com
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
# 识字组件只用 CPU，不去下载几百 MB 的显卡文件
ENV ONNXRUNTIME_NODE_INSTALL=skip ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN npm ci --no-audit --no-fund --registry=${NPM_REGISTRY}
COPY server/ ./
RUN npm run build && npm prune --omit=dev --no-audit --no-fund \
  && cd node_modules/onnxruntime-node/bin/napi-v6 && rm -rf darwin win32 \
  && find linux -mindepth 1 -maxdepth 1 ! -name "$(node -p process.arch)" -exec rm -rf {} +

# ---- 第 3 步：运行环境（只放运行需要的东西）----
FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    STATIC_DIR=/app/public
WORKDIR /app
COPY --from=server /src/server/package.json ./package.json
COPY --from=server /src/server/node_modules ./node_modules
COPY --from=server /src/server/dist ./dist
COPY --from=web /src/web/dist ./public
# 不用管理员身份运行
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
