#!/usr/bin/env bash
# 部署脚本，可重复执行：更新代码 → 安装依赖 → 构建并发布到 nginx 目录 → 重启文章 API。
#
# 更新代码有两种方式：
#   1) 服务器能访问 GitHub：在服务器执行 bash deploy/deploy.sh（git pull）
#   2) 服务器访问 GitHub 很慢或超时：在本机执行 git push vm118 main，
#      服务器上的 post-receive 钩子会调用本脚本并带上 --no-pull
set -euo pipefail

export PATH=/usr/local/bin:/usr/bin:/bin
cd "$(dirname "$0")/.."

if [[ "${1:-}" != "--no-pull" ]]; then
	git pull --ff-only
fi

pnpm install --frozen-lockfile
python3 api/blog_api.py publish

# 已安装 systemd 服务时：unit 文件有更新就同步过去，然后重启让 API 加载最新代码
if [ -f /etc/systemd/system/su-blog-api.service ]; then
	if ! sudo cmp -s deploy/su-blog-api.service /etc/systemd/system/su-blog-api.service; then
		sudo cp deploy/su-blog-api.service /etc/systemd/system/su-blog-api.service
		sudo systemctl daemon-reload
	fi
	sudo systemctl restart su-blog-api
fi
