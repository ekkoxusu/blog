# 溯的博客

线上地址：<https://www.46666666.xyz/blog/>（仓库 <https://github.com/ekkoxusu/blog>）

基于 [Fuwari](https://github.com/saicaca/fuwari)（MIT）改造的 Astro 静态博客，部署在 `/blog/` 子路径下，附带一个只依赖 Python 标准库的文章 API。

## 功能

- 首页 / 归档 / 关于 / 搜索（Pagefind 全文搜索，支持中文）/ 明暗模式与主题色
- 作品页 `/blog/projects/`：按年份分组的时间线（数据在 `src/data/projects.ts`），顶部是 80 岁寿命倒计时
- 文章 API `/blog/api/`：带 token 鉴权的新增 / 编辑文章接口，写入后自动构建并发布，构建失败自动回滚

## 本地开发

```bash
pnpm install
pnpm dev       # http://localhost:4321/blog/
pnpm build     # 产物在 dist/，对应线上的 /blog/
pnpm preview   # 本地预览构建产物
pnpm test      # 倒计时单测（node --test）+ 文章 API 测试（python3 -m unittest）
```

常用文件：

| 用途 | 位置 |
| --- | --- |
| 站点标题、导航、头像、简介、备案号 | `src/config.ts` |
| 文章 | `src/content/posts/*.md`（frontmatter 规则见 `src/content/config.ts`） |
| 关于页 | `src/content/spec/about.md` |
| 作品时间线 | `src/data/projects.ts` |
| 文章 API | `api/blog_api.py`、`api/posts.py` |

## 文章 API

服务监听 `127.0.0.1:18950`，由 nginx 把 `/blog/api/` 反代过去。除健康检查外都必须带请求头
`Authorization: Bearer <TOKEN>`，token 缺失或错误返回 `401`。

token 只存在两处（均为仅本人可读的 600 文件，不要提交进仓库或贴到任何地方）：

- 服务器：`/home/ubuntu/astro-blog/.env`（`BLOG_API_TOKEN=...`）
- 本机：`~/.config/su-blog/token`（只有一行）

读取命令（只给出路径，不要把值打印出来）：`TOKEN=$(cat ~/.config/su-blog/token)`

### 健康检查（无需鉴权）

```bash
curl -s https://www.46666666.xyz/blog/api/health
# {"ok": true}
```

### 新增文章

```bash
TOKEN=$(cat ~/.config/su-blog/token)
curl -s -X POST https://www.46666666.xyz/blog/api/posts \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "文章标题",
    "content": "# 标题\n\n正文（Markdown）。",
    "slug": "my-post",
    "description": "一句话简介",
    "tags": ["随笔"],
    "category": "随笔",
    "draft": false,
    "published": "2026-12-21"
  }'
# 201 {"slug": "my-post", "url": "https://www.46666666.xyz/blog/posts/my-post/"}
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 标题 |
| `content` | 是 | Markdown 正文 |
| `slug` | 否 | 需匹配 `^[a-z0-9][a-z0-9-]{0,80}$`；不传时按标题生成，纯中文标题回退为 `post-日期-时间`；冲突返回 `409` |
| `description` | 否 | 简介，默认空 |
| `tags` | 否 | 字符串数组，默认 `[]` |
| `category` | 否 | 分类，默认空（显示为“未分类”） |
| `draft` | 否 | 草稿，默认 `false`；草稿不会出现在线上 |
| `published` | 否 | `YYYY-MM-DD` 或 ISO 8601 时间，默认当前时间；按上海时区换算后只保留日期 |

请求会同步等待「写入 Markdown → `pnpm build` → 发布」完成后再返回，通常十几秒，超时 180 秒。

### 编辑文章

只传需要修改的字段（`title`、`content`、`description`、`tags`、`category`、`draft`、`published`），
其余 frontmatter 和 slug 保持不变；文章不存在返回 `404`。

```bash
TOKEN=$(cat ~/.config/su-blog/token)
curl -s -X PUT https://www.46666666.xyz/blog/api/posts/my-post \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"title": "新标题", "content": "改过的正文。"}'
# 200 {"slug": "my-post", "url": "https://www.46666666.xyz/blog/posts/my-post/"}
```

### 失败与回滚

构建失败时返回 `500 {"error": "build_failed", "detail": "构建日志末尾"}`，Markdown 会恢复成写入前的内容
（新建的文章直接删除），线上目录不受影响。字段不合法返回 `400`，字段名在 `field` 里。

其它说明：所有写操作串行执行；发布是原子的——产物先拷到 `/var/www/su-blog/releases/<id>`，
再把 `/var/www/su-blog/blog` 软链接一次性切过去。

## 部署（vm118）

服务器布局：

| 路径 | 说明 |
| --- | --- |
| `/home/ubuntu/astro-blog` | 代码目录（git 仓库，`origin` 指向 GitHub） |
| `/var/www/su-blog/blog` | 指向最新构建产物的软链接（nginx `root /var/www/su-blog;`） |
| `/etc/nginx/sites-available/ayeria` | vhost，仓库副本在 `deploy/nginx-ayeria.conf` |
| `su-blog-api.service` | 文章 API，unit 文件在 `deploy/su-blog-api.service` |

更新线上（两种方式，任选其一）：

```bash
# 方式一：从本机推送部署（推荐）。vm118 访问 GitHub 很慢，git pull 经常超时，所以日常用推送；
# 服务器收到推送后由 deploy/post-receive 钩子自动完成下面的构建发布步骤。
git remote add vm118 ssh://vm118/home/ubuntu/astro-blog   # 只需一次
git push vm118 main

# 方式二：服务器能访问 GitHub 时，在服务器上执行
ssh vm118 'cd /home/ubuntu/astro-blog && bash deploy/deploy.sh'
```

两种方式都会：安装依赖 → `pnpm build`（含 Pagefind）→ 发布到 `/var/www/su-blog/blog` → 重启 `su-blog-api`。

注意：通过 API 新增 / 编辑的文章只存在于服务器的工作区里（未提交）。想把它们同步回本机或 GitHub，可以
`rsync -av vm118:/home/ubuntu/astro-blog/src/content/posts/ ./src/content/posts/`；如果服务器上的文章被 API 改过、
而本机又改了同一篇再推送，推送会被 git 拒绝，需要先在服务器上 `git stash` 或提交。

推送部署的初始化（服务器上只需一次）：

```bash
git init -b main /home/ubuntu/astro-blog
git -C /home/ubuntu/astro-blog config receive.denyCurrentBranch updateInstead
ln -s ../../deploy/post-receive /home/ubuntu/astro-blog/.git/hooks/post-receive   # 代码推上去之后再执行
```

首次安装或改动服务 / nginx 配置后：

```bash
sudo cp deploy/su-blog-api.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl restart su-blog-api
sudo cp deploy/nginx-ayeria.conf /etc/nginx/sites-available/ayeria && sudo nginx -t && sudo systemctl reload nginx
```

查看服务状态与日志：`systemctl status su-blog-api`、`journalctl -u su-blog-api -n 50`
（日志里不会出现 token）。

## 相对上游 Fuwari 的改动

- `site` / `base: "/blog"`：修正 RSS `<link>`、robots.txt 的 sitemap 路径等子路径问题
- 样式入口改为 `src/styles/main.css` 统一 `@import`，构建不再依赖文件处理顺序（上游偶发 `link class does not exist`）
- Svelte 组件用到的图标本地化（`scripts/gen-icons.mjs` 生成 `src/utils/icons.ts`），不再运行时请求 iconify API
- 新增作品时间线页、寿命倒计时（纯函数在 `src/utils/lifespan.ts`，另有 `scripts/lifespan_check.py` 用标准库 `zoneinfo` 交叉核对时间戳）
- 新增 404 页；移动端菜单点击后自动收起

## 致谢

基于 [saicaca/fuwari](https://github.com/saicaca/fuwari)（MIT License，上游提交 `6d39b0d`），LICENSE 文件保留在仓库根目录。
