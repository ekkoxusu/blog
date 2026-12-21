#!/usr/bin/env bash
# 部署脚本，可重复执行：拉取代码 → 安装依赖 → 构建并发布到 nginx 目录 → 重启文章 API。
# 用法（在服务器 /home/ubuntu/astro-blog 下）：bash deploy/deploy.sh
set -euo pipefail

cd "$(dirname "$0")/.."

git pull --ff-only
pnpm install --frozen-lockfile
python3 api/blog_api.py publish

# 让 API 进程加载最新代码（已安装 systemd 服务时）
if systemctl cat su-blog-api.service >/dev/null 2>&1; then
	sudo systemctl restart su-blog-api
fi
