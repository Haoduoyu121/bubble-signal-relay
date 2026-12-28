#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v docker >/dev/null 2>&1; then
  echo "未找到 docker。请先安装 Docker Engine 和 Docker Compose v2。" >&2
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "未找到 docker compose v2。" >&2
  exit 1
fi

if [ ! -f .env ]; then
  SETUP_TOKEN="$(openssl rand -hex 18 2>/dev/null || date +%s%N | sha256sum | cut -c1-36)"
  cat > .env <<EOF
PORT=8787
DATA_DIR=./data
SETUP_TOKEN=${SETUP_TOKEN}
HOST=0.0.0.0
PUBLIC_BASE_URL=
LOG_LEVEL=info
EOF
  chmod 600 .env
  echo "已生成 .env，初始化口令：${SETUP_TOKEN}"
fi

set -a
# shellcheck disable=SC1091
source .env
set +a

mkdir -p data
echo "正在构建并启动 Bubble Signal Relay..."
docker compose up -d --build

echo
echo "服务已启动。"
echo "打开 http://<服务器公网IP>:${PORT:-8787} 进入初始化向导。"
echo "初始化时需要用到 .env 里的 SETUP_TOKEN（如果已设置）。"
