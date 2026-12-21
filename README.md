# noyacg-mcp

[NoyAcg / noymanga.com](https://noymanga.com) 的 **MCP server** —— 让 AI agent 直接看社区、读帖子、查榜单、发帖评论、签到、管徽章。

基于仓库 [NoyAcg-API-Collect](https://github.com/kwkare/NoyAcg-API-Collect) 里逐条实测过的接口契约实现，**TypeScript + stdio**，接 Claude Desktop / Cursor / 任何支持 MCP 的宿主。

最省事的用法：**配好路径 → 让 agent 弹个浏览器窗口 → 你自己登录 → 完事**。不用翻 DevTools 复制 cookie。

```text
你：看看社区今天有什么热闹，挑两条有意思的说给我听
agent → noy_list_posts(sort=like) → noy_read_post(78912) → noy_inbox(kind=count)
agent：今天热帖是……（附带评论里在吵什么）
```

## 特性

- **请求自动重试**：只读请求遇到网络错误、超时、HTTP 429 或 5xx 时最多重试两次；写操作仅在确定连接尚未建立时重试，结果不确定时提示先检查站点状态；`retry: 0` 明确禁用重试
- **写操作结果确认**：成功提交后立即记录审计；回读失败时提示先检查站点，避免重复提交。评论、点赞、徽章及签到的并发操作在单个 MCP 进程内排队
- **图片缓存自动清理**：`noy_download_image` 下载到缓存目录的图片默认保留 7 天；MCP 启动时与下载后（同一进程最多每小时一次）自动删除超过期限的普通文件，忽略目录与符号链接；可用 `NOY_IMAGE_CACHE_MAX_AGE_DAYS` 调整天数（`0` / `off` 关闭）
- **图片和删除校验**：图片重定向逐跳检查站点地址，下载上限 20 MB；删除评论前确认目标出现在当前可见评论中且属于当前账号
- **浏览器登录**：`noy_browser_login` 打开独立 Chrome 窗口，用户自己登录，自动抓 `NOY_SESSION` 并保存，**当前进程立刻生效**
- **会话热刷新**：运行期间自动检测会话文件变化；Cookie 过期后用 `noyacg-mcp login` 或 `noy_browser_login` 重新登录，下一次工具调用自动使用新 cookie，**不需要重启 / 重载 MCP 客户端**
- **46 个默认任务级工具**：覆盖「看帖」「发评论」「签到」「收藏 / 分类」「搜索 / 分类 / 榜单」「動畫」「阅读进度 / 历史」「积分流水 / 积分商店」「推送」等任务；配置可关闭部分工具或额外启用账号密码登录
- **寫操作护栏**：批量删收藏、删除收藏分类、清空历史、购买积分商店物品（会扣积分）都要求 `confirm=true`；收藏 / 動畫收藏切换会先读状态再写并回读确认
- **6 个资源**（`noy://`）：主页资料、首页榜单、最新帖、未读数、表情包代码表，可按需加载 / 缓存
- **2 个提示词模板**：社区速览、评论起草
- **写操作直接执行 + 审计日志**：成功提交写操作后尽力追加 JSONL，记录提交及回读结果；日志写入失败会输出到 stderr
- **把踩过的坑写进工具里**：`allow-adult` 默认 false、点赞幂等、徽章 ID 校验、签到先查再签、表情包大小写检查……

## 安装

```bash
git clone https://github.com/kwkare/NoyAcg-MCP.git
cd NoyAcg-MCP
npm ci
npm run build

# 登录（会弹出 Chrome，登录一次即可）
node dist/index.js login
node dist/index.js status     # 确认会话有效
```

要求 Node.js ≥ 18.17，以及 Chrome（或 Edge / `npx playwright install chromium`）。

## 配置

登录态有三种给法，**优先级：环境变量 > 本地会话文件**。

| 方式 | 怎么做 | 适合 |
| --- | --- | --- |
| **A. 浏览器登录**（推荐） | `node dist/index.js login`，或让 agent 调 `noy_browser_login` | 所有人，尤其是懒得碰 DevTools 的 |
| B. 环境变量 | MCP 配置里写 `NOY_SESSION` | 多账号切换 / 容器 / 服务器 |
| C. 会话文件 | 直接写 `~/.noyacg-mcp/session.json` | 脚本化部署 |

### A. 浏览器登录（推荐）

```bash
node dist/index.js login          # 打开 Chrome，登录后自动保存并关闭
node dist/index.js login --timeout 120
```

- 用的是**独立 profile**（`~/.noyacg-mcp/browser`），不会动你日常浏览器的登录态；
- 登录过一次之后再打开：先 headless 探测（约 2 秒），命中就**直接复用、不弹窗**，并保存会话；
- 想换账号：`noy_logout` 再 `login`；想彻底作废这个 cookie：`noyacg-mcp logout --revoke`；
- Cookie 存到 `~/.noyacg-mcp/session.json`，权限 `0600`；
- 也可以在对话里让 agent 调 `noy_browser_login`：先 `action=open` 弹窗，登录好后 `action=wait` 保存，**不用重启 MCP**。
- 正在运行的 MCP 进程会自动检测会话文件变化（热刷新）：用命令行 `noyacg-mcp login` 在另一个进程登录并写入文件后，下一次工具调用直接使用新 cookie，无需重载 MCP 进程；若站点返回 `status=login` 而文件已更新，会刷新后自动重试一次。
- Linux 上如果 MCP 由后台服务启动且没有桌面环境变量，会尝试从当前用户的 systemd 会话获取显示配置；若仍无法打开窗口，请检查桌面会话及 `DISPLAY` / `WAYLAND_DISPLAY`、`XDG_RUNTIME_DIR`。

> 会话文件里是明文 Cookie，等同账号凭证。别提交到 git、别随手发给别人。

### B. Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json`（macOS）或 `%APPDATA%\Claude\claude_desktop_config.json`（Windows）：

```json
{
  "mcpServers": {
    "noyacg": {
      "command": "node",
      "args": ["/absolute/path/to/NoyAcg-MCP/dist/index.js"]
    }
  }
}
```

不需要 `env`：登录态从 `~/.noyacg-mcp/session.json` 读。想用环境变量覆盖，就再加 `"env": { "NOY_SESSION": "..." }`（见 `examples/claude_desktop_config.cookie.json`）。

### Cursor / 其它

`.cursor/mcp.json`（项目级）或 `~/.cursor/mcp.json`（全局），结构同上。VS Code、Cline、Continue 等只要是 stdio MCP 客户端都一样。

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NOY_SESSION` | — | 站点 Cookie 的值（也可以粘贴整段 `NOY_SESSION=xxx`）；**优先级最高**，但它是静态值、不会热刷新（重新登录后需改配置并重启，推荐改用会话文件或浏览器登录） |
| `NOY_SESSION_FILE` | `~/.noyacg-mcp/session.json` | 本地会话文件路径 |
| `NOY_BROWSER` | 自动探测 | 指定浏览器通道：`chrome` / `msedge` / `chromium` |
| `NOY_BROWSER_PROFILE` | `~/.noyacg-mcp/browser` | 浏览器登录用的独立 profile 目录 |
| `NOY_BROWSER_HEADLESS` | `false` | 无头模式（服务器 / CI） |
| `NOY_DISABLE_BROWSER_LOGIN` | `false` | `true` 时不注册 `noy_browser_login`（无桌面环境） |
| `NOY_ALLOW_ADULT` | `false` | 内容分级默认值；工具参数 `adult` 可逐次覆盖 |
| `NOY_READONLY` | `false` | `true` 时不注册社区、图床及账号密码登录等写工具；浏览器登录和登出仍可用 |
| `NOY_AUDIT_LOG` | `~/.noyacg-mcp/audit.jsonl` | 写操作审计日志；设成 `off` 关闭 |
| `NOY_TIMEOUT_MS` | `30000` | 普通请求每次尝试的超时 |
| `NOY_UPLOAD_TIMEOUT_MS` | `120000` | 图床上传及下载每次尝试的超时（服务端会转码，比较慢） |
| `NOY_MAX_UPLOAD_MB` | `20` | 单张图片上传的配置上限；帖文图片还受 3 MiB 上限约束，取两者中较小值。下载图片固定上限为 20 MiB |
| `NOY_COMMENT_COOLDOWN_MS` | `25000` | 同一进程内两次成功评论之间的最小间隔，须为正数 |
| `NOY_IMAGE_CACHE_DIR` | `~/.noyacg-mcp/images` | 下载图片的本地缓存目录 |
| `NOY_IMAGE_CACHE_MAX_AGE_DAYS` | `7` | 图片缓存保留天数；启动时与下载后（限频）自动清理超过该天数的文件；`0` 或 `off` 关闭清理 |
| `NOY_ALLOW_PASSWORD_LOGIN` | `false` | `true` 才注册 `noy_login`（见下方安全说明） |
| `NOY_BASE_URL` / `NOY_BUCKET_URL` | 官方域名 | 指向自建 / 测试环境时用 |

## 工具

### 只读

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `noy_whoami` | 资料、积分、徽章、佩戴状态；也是会话探活 | — |
| `noy_book_detail` | 漫画详情：资料、章节（按分类）、售价、推荐、首屏评论 | `bid`、`comment_limit` |
| `noy_book_comments` | 漫画评论分页（主键是 `cid`） | `bid`、`page`、`limit` |
| `noy_download_image` | 把社区图片下载到本地（自动带 Referer 绕过防盗链） | `source`、`inline` |
| `noy_home_feed` | 首页榜单 + 番剧推荐 + 标签 | `shelf`、`adult`、`limit` |
| `noy_list_posts` | 社区列表（最新 / 热门） | `sort`、`page`、`limit` |
| `noy_search_posts` | 搜索帖子（标题 / 正文 / 作者名） | `query`、`sort`、`page`、`limit` |
| `noy_read_post` | 帖子正文 + 图片 + 评论 + 楼中楼预览 | `post_id`、`comment_limit` |
| `noy_read_comment_replies` | 楼中楼完整列表 | `post_id`、`rid`、`page` |
| `noy_inbox` | 未读数 / 书籍评论回覆 / 社區回覆 / 系統訊息 | `kind`、`page`、`limit` |
| `noy_signin_status` | 今天签没签、连续天数 | — |
| `noy_list_badges` | 徽章全集 + 佩戴状态（真实 ID 在这里） | — |
| `noy_list_favorites` | 收藏列表（书籍 / 動畫；支持分类与关键词） | `class`、`page`、`filter` |
| `noy_list_favorite_classes` | 收藏分类列表（自定义分类） | — |
| `noy_favorite_updates` | 批量查询收藏章节更新 | `bids`（1~20） |
| `noy_list_push` | 更新推送列表 / 未读 | `kind=all\|unread` |
| `noy_reading_progress` | 云端阅读进度 | `bid` |
| `noy_list_history` | 浏览历史分页 | `start` |
| `noy_list_point_records` | 积分流水（每页 40 条，value 单位 1/100） | `page` |
| `noy_list_store_items` | 积分商店商品 / 价格 / 库存 / 已拥有权限 | `page` |
| `noy_search_books` | 搜索书籍 / 動畫（综合 / 标签 / 作者） | `query`、`mode`、`sort`、`type`、`finished`、`page` |
| `noy_list_tags` | 分类标签 | — |
| `noy_browse_books` | 最新 / 阅读榜 / 收藏榜 / 高质榜 / 收藏推荐 / 随机 | `view`、`period`、`sort`、`finished`、`page` |
| `noy_list_streams` | 動畫 / 流媒體列表 | `page` |
| `noy_stream_detail` | 動畫详情 + 可选播放 hash | `sid`、`version`、`hash_page` |

### 登录

| 工具 | 作用 | 说明 |
| --- | --- | --- |
| `noy_browser_login` | 打开浏览器让用户登录，自动抓 Cookie 并保存 | `action=open\|wait\|cancel`；独立 profile；**登录过就直接复用、不弹窗**；保存后立即生效 |
| `noy_logout` | 清除本地登录态 | 默认只清本地；`revoke=true` 会调 `/api/logout` **吊销服务端会话**（不可逆） |
| `noy_login` | 使用邮箱和密码登录 | 默认不注册；设置 `NOY_ALLOW_PASSWORD_LOGIN=true` 且未启用只读模式时可用 |

### 写操作（删除需显式确认）

| 工具 | 作用 | 备注 |
| --- | --- | --- |
| `noy_upload_images` | 本地图片 → 图床，返回 `image/<file>` | 单张最多 3 MiB；服务端统一转 webp |
| `noy_create_post` | 发帖（可带图） | 标题最多 36 字符、正文最多 2048 字符、单张图片最多 3 MiB；可用 `noy_delete_post` 删除自己的帖子 |
| `noy_comment` | 顶层评论 / 楼中楼回复 | 最多 128 字符；尝试回读新 rid，符合校验条件的评论可删除 |
| `noy_edit_post` | 改标题 / 正文 | 改不了图片，且会覆盖原文 |
| `noy_like_post` | 点赞 / 取消 | 先读后写，`action=like\|unlike\|toggle` |
| `noy_checkin` | 每日签到 | 已签则跳过，返回积分变化 |
| `noy_set_badge` | 佩戴 / 取消佩戴 | 先校验 ID（接口本身不校验） |
| `noy_set_profile_image` | 设置头像 / 主页背景图 | 走 `upload_avatar` / `upload_bg`；**覆盖**旧图，会返回旧地址便于回滚 |
| `noy_delete_post` | 删除自己的帖子 | `remove_content(item=community)`；必须 `confirm=true`；服务端不校验 id，结果以回读为准 |
| `noy_delete_comment` | 删除自己的评论 | 必须 `confirm=true`，且目标须出现在当前可见评论或回复预览中并属于当前账号 |
| `noy_favorite_book` | 收藏 / 取消收藏书籍 | `bid`、`action=add\|remove\|toggle`、`class_id`；会回读 `Book.F` |
| `noy_move_favorites` | 批量移动收藏分类 | `book_ids`（1~20）、`class`（分类 id 或 `default`） |
| `noy_remove_favorites` | 批量删除收藏 | 必须 `confirm=true`；逐本回读确认 |
| `noy_manage_favorite_class` | 新增 / 编辑 / 删除收藏分类 | 删除需 `confirm=true`；新增不返回 id |
| `noy_toggle_stream_favorite` | 收藏 / 取消收藏動畫 | `sid`；需流媒体权限；先读后写 + 回读 |
| `noy_sync_reading` | 上传阅读进度 | `bid`、`chapter_id` |
| `noy_clear_history` | 清空浏览历史 | 必须 `confirm=true`；清空后回读 |
| `noy_buy_store_item` | 购买积分商店物品（**会真实扣积分**） | 必须 `confirm=true`；未确认时先显示商品与价格（price 单位为 1/100 积分） |
| `noy_mark_push_read` | 标记某作品推送已读 | `comic_id` |

文字长度按 UTF-16 代码单元计算，空格、换行和表情代码都计入；例如一般 emoji 占两个代码单元。编辑帖子时同样检查标题和正文。已上传的图片引用无法在本地检查原文件大小。

## 资源

| URI | 内容 |
| --- | --- |
| `noy://profile` | 当前账号资料（邮箱已省略） |
| `noy://feed/home` | 首页榜单（全年龄） |
| `noy://feed/home/adult` | 首页榜单（R18） |
| `noy://community/latest` | 社区第一页（含置顶帖） |
| `noy://inbox/unread` | 三个 tab 的未读数 |
| `noy://stickers` | 4 组 57 个表情包：代码 + **含义** + 图片地址（按 meaning 挑） |

## 提示词

- `noy_digest`：翻社区、挑帖子、读评论，输出速览（可指定关注主题）
- `noy_reply_draft`：读帖后按指定语气起草评论（默认只起草、不发送）

## 安全与边界

**这个 MCP 会真的操作你的账号。** 设计上的护栏：

- **Cookie 只存在本地**：`~/.noyacg-mcp/session.json`（0600）与独立浏览器 profile；登录过程不经过第三方，密码直接输在 noymanga 的页面上
- **写操作会产生真实效果**：删除帖子/评论、批量删收藏、删除收藏分类、清空历史、购买积分商店物品要求 `confirm=true`；写请求成功提交后尽力写入审计日志，日志失败时输出到 stderr。敏感字段会打码，审计也可能包含帖子、评论正文
- **积分商店会真的扣积分**：`noy_buy_store_item` 未确认前只显示价格与余额提示，确认后才调用 `buy_store`；`price` 单位是 1/100 积分（例如 1500 = 15.00 积分），购买不可逆
- `NOY_READONLY=true` 会关闭社区、图床和账号密码登录等写工具；`noy_browser_login` 和 `noy_logout` 仍然注册，后者的 `revoke=true` 可吊销服务端会话
- `noy_like_post` / `noy_set_badge` 都是「先读当前状态 → 需要才调」，避免重复调用把自己翻转回去；同一 MCP 进程内按目标串行，其他进程或设备不受此锁约束
- 删除评论时，仅能删除在当前详情页的评论或回复预览中确认属于当前账号的目标；未显示的评论无法通过当前删除工具确认归属，因此不会执行删除
- `noy_set_badge` 会先校验 ID：官方接口**不校验**，传垃圾值会永久写进 `show` 数组
- `noy_create_post` 会检查正文里的表情包代码：大小写写错会被前端**静默吞掉**（不是显示成文字），工具会直接警告
- 账号密码登录默认**不注册**（密码会进对话记录与宿主日志），要开得显式设 `NOY_ALLOW_PASSWORD_LOGIN=true`

其它事实（都会影响 agent 的判断）：

- 帖子 / 评论有删除接口 `POST /api/v3/remove_content`（`item=community` / `community_reply`），2026-10-31 实测；**服务端不校验** id / item / 重复删除，一律返回 ok——工具会尝试回读，评论不在当前预览中并不等于完全确认删除。web 端只有评论删除按钮，没有删帖按钮
- 点赞、徽章佩戴都是**开关式**，重试一次 = 翻转回去
- 签到按 **UTC+8 00:00** 重置，每次 +1 积分；重复签到返回**数字** `status=500`
- 内容分「全年龄 / R18」两套**互斥**内容池，`allow-adult` 不同则榜单、标签全变
- 站内没有「标记已读」接口：打开消息页即已读

## 开发

```bash
npm run build      # tsc
npm test           # 单元 + 集成测试，运行前自动 build；不碰真实站点
npm run smoke      # 真正拉起 stdio server 走一遍 JSON-RPC
node dist/index.js status   # 检查真实登录态
```

测试与检查分四层：

1. `test/client.test.mjs` + `test/retry.test.mjs`：HTTP 客户端、重试、响应错误及图片下载边界
2. `test/tools.test.mjs` + `test/extended.test.mjs` + `test/mock-site.mjs`：**完整 MCP 协议**跑全部工具，含发帖 / 评论 / 点赞 / 签到 / 徽章 / 收藏 / 阅读进度 / 积分商店 / 動畫 等读写流程（对假站点，不会产生真实内容）
3. `test/session.test.mjs` + `test/browser-login.test.mjs`：会话文件读写与权限、headless Chrome 上的真实登录流程（抓 cookie → 校验 → 落盘）、MCP 工具端到端；本机没有浏览器时自动 skip
4. `scripts/smoke.mjs`：未登录状态下的工具清单、资源、提示词、错误提示

接口契约以 [NoyAcg-API-Collect](https://github.com/kwkare/NoyAcg-API-Collect) 的 `docs/` 为准；那边是人工实测记录，这边是它的可执行封装。

## 两个容易踩的运行时限制

| 限制 | 表现 | 本服务的处理 |
| --- | --- | --- |
| 图床防盗链 | 直接抓 `bucket.noymanga.com/...` 会 **403**（浏览器能看是因为自动带 `Referer`） | `noy_download_image` 自动带 Referer 下载到本地并返回路径；也可以 `inline=true` 直接返回图片内容 |
| 评论冷却 | 连续发评论会失败（约 **25 秒**） | `noy_comment` 根据同一 MCP 进程上次成功评论的时间自动等待；其他进程或设备的评论不在记录范围内 |

## 许可证

MIT。非官方项目，与 NoyAcg 官方无关；请遵守站点规则，不要用它刷帖 / 刷积分。
