import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NoyClient } from "../client.js";
import type { Config } from "../config.js";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { NoyApiError } from "../errors.js";
import { pruneImageCache, type PruneResult } from "../image-cache.js";
import { clip, describeError, failText, fmtTime, fmtUntil, json, okText, run } from "../format.js";

export interface ToolContext {
  client: NoyClient;
  cfg: Config;
}

/** 所有「内容向」接口共用的分级开关 */
export const adultParam = z
  .boolean()
  .optional()
  .describe(
    "是否请求成人向内容（allow-adult 请求头）。不传则用环境变量 NOY_ALLOW_ADULT，默认 false。" +
      "注意 /api/home 的服务端默认值是 true（不带就是 R18），本项目会显式传 false。",
  );

export const pageParam = z.coerce.number().int().min(1).max(9999).optional().describe("页码，从 1 开始");

export function bookLine(book: Record<string, any>, index: number): string {
  const parts = [
    `${index}. 《${clip(String(book.Bookname ?? "?"), 40)}》 Bid ${book.Bid}`,
    book.Author ? clip(String(book.Author), 24) : null,
    typeof book.Views === "number" ? `${book.Views} 浏览` : null,
    typeof book.Favorites === "number" ? `${book.Favorites} 收藏` : null,
    book.Adult === 1 ? "R18" : book.Adult === 0 ? "全年龄" : null,
    book.Status === 1 ? "完结" : book.Status === 0 ? "连载" : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

export function postLine(post: Record<string, any>, index: number): string {
  const expired = typeof post.expired === "number" && post.expired * 1000 < Date.now();
  return [
    `${index}. #${post.id} 《${clip(String(post.title ?? ""), 40)}》`,
    `@${post.username}`,
    fmtTime(post.time),
    `赞 ${post.like} / 回复 ${post.reply}`,
    post.is_like ? "已赞" : null,
    (post.image?.length ?? 0) > 0 ? `${post.image.length} 图` : null,
    expired ? "⚠️ 已过 90 天展示期" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function bookDetailLine(info: Record<string, any>): string {
  const status = info.Status === 1 ? "完结" : info.Status === 0 ? "连载中" : "—";
  // RatingSUM 是 10 分制，站点界面按 5 星显示（÷2）；这里保留原始分值并标注刻度
  const rating = info.RatingCount > 0 ? `${info.RatingSUM}/10（${info.RatingCount} 人评分）` : "暂无评分";
  return [
    `《${info.Bookname}》Bid ${info.Bid}`,
    `作者 ${info.Author || "—"} · ${info.publish_year || "年份未知"} · ${status} · ${info.Adult === 1 ? "R18" : "全年龄"}`,
    `阅读 ${info.Views ?? 0} · 收藏 ${info.Favorites ?? 0} · 评分 ${rating}`,
    info.Ptag ? `标签 ${String(info.Ptag).split(" ").filter(Boolean).join(" / ")}` : null,
    info.alias ? `别名 ${info.alias}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export function chapterOverview(chapters: Record<string, any> | undefined, perCategory = 4): string[] {
  const categories: Record<string, any>[] = chapters?.categories ?? [];
  const data: Record<string, any[]> = chapters?.data ?? {};
  const lines: string[] = [];
  let total = 0;
  for (const category of categories) {
    const list = data[String(category.id)] ?? [];
    total += list.length;
    const names = list.slice(0, perCategory).map((chapter) => chapter.name);
    lines.push(
      `- ${category.name}（${list.length} 话）${names.length ? `：${names.join(" / ")}${list.length > names.length ? " …" : ""}` : ""}`,
    );
  }
  return [`📚 章节：${categories.length} 类，共 ${total} 话`, ...lines];
}

export function commentLine(comment: Record<string, any>, index?: number): string {
  // 帖子评论主键是 rid，书籍评论是 cid
  const idLabel = comment.rid !== undefined ? `rid ${comment.rid}` : `cid ${comment.cid}`;
  const head = [
    index !== undefined ? `${index}.` : "-",
    idLabel,
    `@${comment.username}`,
    comment.area ? `(${comment.area})` : null,
    fmtTime(comment.time),
    typeof comment.reply_num === "number" && comment.reply_num > 0 ? `楼中楼 ${comment.reply_num}` : null,
  ].filter(Boolean);
  const prefix = comment.reply_username ? `回复 @${comment.reply_username}：` : "";
  return `${head.join(" ")}\n   ${prefix}${clip(String(comment.content ?? ""), 400)}`;
}

function pointsText(units: number): string {
  const value = Number(units ?? 0) / 100;
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}`;
}

function streamLine(stream: Record<string, any>, index: number): string {
  return [
    `${index}. sid ${stream.sid} 《${clip(String(stream.name ?? "?"), 40)}》`,
    `${stream.count ?? "?"} 集`,
    stream.f ? "已收藏" : null,
    `${stream.views ?? 0} 播放`,
    `${stream.favorites ?? 0} 收藏`,
    stream.up_time ? `更新 ${fmtTime(stream.up_time)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

const PERIOD_LABEL: Record<string, string> = { day: "日榜", week: "週榜", moon: "月榜" };

const IMAGE_CACHE_CLEAN_INTERVAL_MS = 60 * 60 * 1000;
let lastImageCacheCleanupAt = 0;

/** best-effort 清理图片缓存；同一进程内默认最多每小时扫描一次 */
async function cleanupImageCache(cfg: Config, force = false): Promise<PruneResult | null> {
  if (!cfg.imageCacheMaxAgeDays || cfg.imageCacheMaxAgeDays <= 0) return null;
  const now = Date.now();
  if (!force && now - lastImageCacheCleanupAt < IMAGE_CACHE_CLEAN_INTERVAL_MS) return null;
  lastImageCacheCleanupAt = now;
  const result = await pruneImageCache(cfg.imageCacheDir, cfg.imageCacheMaxAgeDays * 86_400_000, now).catch(() => null);
  if (result && result.removed > 0) {
    console.error(`[noyacg-mcp] 图片缓存清理：删除 ${result.removed} 个超过 ${cfg.imageCacheMaxAgeDays} 天的文件`);
  }
  return result;
}

export function registerReadTools(server: McpServer, ctx: ToolContext): void {
  const { client, cfg } = ctx;

  server.registerTool(
    "noy_whoami",
    {
      title: "我的账号资料",
      description:
        "读取当前 NOY_SESSION 的账号资料：昵称、UID、积分、注册时间、头像，以及全部徽章 + 佩戴中的徽章。" +
        "这也是最轻的会话探活方式（无副作用），怀疑 cookie 失效时先调它。",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const info = (await client.userinfo()).userinfo ?? {};
        const badgePayload = await client.badges();
        const all: Record<string, any>[] = badgePayload.data ?? [];
        const wearing = new Set<string>((badgePayload.show ?? []).map(String));
        // userinfo.Badge[].Id 恒为 0，真实 ID 只能用 Img 反查 /api/badge
        const idByImg = new Map(all.map((b) => [String(b.Img), b.Id]));

        const badges = (info.Badge ?? []).map((b: Record<string, any>) => {
          const id = idByImg.get(String(b.Img)) ?? null;
          return { id, name: b.Name, wearing: id !== null && wearing.has(String(id)) };
        });
        const worn = badges.filter((b: { wearing: boolean }) => b.wearing);

        const email = typeof info.Email === "string" ? info.Email : "";
        const masked = email.includes("@")
          ? `${email.slice(0, 1)}***@${email.split("@")[1]}`
          : email ? "***" : "—";

        return [
          `👤 ${info.Username}（UID ${info.Uid} / Uhash ${info.Uhash}）`,
          `积分 ${info.Integral} · 注册 ${fmtTime(info.Time)} · 评论数 ${info.CommentLen ?? 0}`,
          `邮箱 ${masked}`,
          `头像 ${client.bucketImageUrl(info.Avatar) ?? "—"}`,
          `徽章 ${badges.length} 枚，佩戴中 ${worn.length} 枚` +
            (worn.length ? `：${worn.map((b: Record<string, any>) => `${b.name}（#${b.id}）`).join("、")}` : ""),
          "",
          "全部徽章：",
          ...badges.map(
            (b: Record<string, any>) => `- #${b.id ?? "?"} ${b.name}${b.wearing ? " ✅佩戴中" : ""}`,
          ),
        ].join("\n");
      }),
  );

  server.registerTool(
    "noy_home_feed",
    {
      title: "首页榜单 / 番剧推荐",
      description:
        "读取首页聚合数据：公告、四个书籍榜单（日收藏 / 日阅读 / 推荐位 / 编辑推荐）和番剧推荐（stream）。" +
        "注意：allow-adult=false 与 true 是两套互斥内容池，标签也会变；stream 只有带 v=3 才返回，本项目已默认带上。",
      inputSchema: {
        shelf: z
          .enum(["all", "favDay", "readDay", "fs", "proportion", "stream"])
          .default("all")
          .describe("取哪个榜单；all = 全部（每榜按 limit 截断）"),
        adult: adultParam,
        limit: z.number().int().min(1).max(20).default(8).describe("每个榜单返回多少条"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ shelf, adult, limit }) =>
      run(async () => {
        const data = await client.home(adult);
        const level = (adult ?? cfg.defaultAdult) ? "R18（allow-adult: true）" : "全年龄（allow-adult: false）";
        const tags: string[] = data.tags ?? [];
        const lines: string[] = [
          `📚 首页 · ${level}`,
          `公告：${clip(String(data.bulletin?.text ?? "—"), 80)}`,
          `标签（${tags.length}）：${tags.slice(0, 20).join(" / ")}`,
        ];

        const shelves: [string, string][] = [
          ["favDay", "日收藏榜"],
          ["readDay", "日阅读榜"],
          ["fs", "推荐位"],
          ["proportion", "编辑推荐"],
          ["stream", "番剧推荐"],
        ];

        for (const [key, label] of shelves) {
          if (shelf !== "all" && shelf !== key) continue;
          const items: Record<string, any>[] = data[key] ?? [];
          lines.push("", `【${label}】${items.length} 条${items.length === 0 ? "（无数据）" : ""}`);
          if (key === "stream") {
            for (const [i, item] of items.slice(0, limit).entries()) {
              lines.push(
                `- 《${clip(String(item.name ?? "?"), 40)}》 sid ${item.sid} · ${item.count ?? "?"} 集 · ` +
                  `${item.views ?? 0} 浏览 · ${item.favorites ?? 0} 收藏 · 更新 ${fmtTime(item.up_time)}`,
              );
              if (i === limit - 1) break;
            }
          } else {
            for (const [i, book] of items.slice(0, limit).entries()) lines.push(bookLine(book, i + 1));
          }
        }

        lines.push(
          "",
          `Bid / sid 汇总（供后续引用）：${JSON.stringify({
            favDay: (data.favDay ?? []).slice(0, limit).map((b: any) => b.Bid),
            readDay: (data.readDay ?? []).slice(0, limit).map((b: any) => b.Bid),
            fs: (data.fs ?? []).slice(0, limit).map((b: any) => b.Bid),
            proportion: (data.proportion ?? []).slice(0, limit).map((b: any) => b.Bid),
            stream: (data.stream ?? []).slice(0, limit).map((s: any) => s.sid),
          })}`,
        );
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_list_posts",
    {
      title: "社区帖子列表",
      description:
        "按最新或最热翻社区帖子列表（每页约 40 条）。第 1 页会多带一条置顶帖；`len` 是近似总数会浮动，判断是否到底请用 `over`。" +
        "列表里没有评论内容，要看评论用 noy_read_post。**按关键词找帖子请用 noy_search_posts**，不要靠翻页。",
      inputSchema: {
        sort: z.enum(["new", "like"]).default("new").describe("new = 最新；like = 热门"),
        page: pageParam,
        limit: z.number().int().min(1).max(42).default(12).describe("返回多少条摘要"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ sort, page, limit, adult }) =>
      run(async () => {
        const data = await client.communityList({ page: page ?? 1, type: sort, adult });
        const posts: Record<string, any>[] = data.info ?? [];
        const lines = [
          `🗂 社区 · ${sort === "like" ? "热门" : "最新"} · 第 ${page ?? 1} 页 · 本页 ${posts.length} 条 · 总数约 ${data.len}`,
          data.top ? "（第 1 页含置顶帖，通常是发布时间很早的那条）" : "",
          "",
          ...posts.slice(0, limit).map((post, index) => postLine(post, index + 1)),
        ].filter(Boolean);
        if (posts.length > limit) lines.push("", `…还有 ${posts.length - limit} 条未展示（调大 limit 或用 page 翻页）`);
        lines.push(
          "",
          `over=${data.over}${data.over ? "（已到最后一页）" : "（还有下一页）"}`,
          `帖子 ID：${posts.slice(0, limit).map((p) => p.id).join(", ")}`,
        );
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_search_posts",
    {
      title: "搜索社区帖子",
      description:
        "按关键词搜社区帖子。底层是 `community_list` 的 `filter` 参数（站内叫「过滤」），" +
        "同时匹配**标题、正文、作者名**，英文不区分大小写；空格是**普通字符**，不是多词 AND 条件。\n" +
        "命中总数看 `len`（会随筛选轻微浮动），翻页用 `over` 判断。第 1 页会带置顶帖。\n" +
        "⚠️ 站内 web 搜索框（/api/v4/search/fetch）只搜**书籍**，搜帖子只能走这个接口。",
      inputSchema: {
        query: z.string().min(1).max(80).describe("关键词（中文 / 英文均可，单个词组效果最好）"),
        sort: z.enum(["new", "like"]).default("new").describe("new = 按时间；like = 按热度"),
        page: pageParam,
        limit: z.number().int().min(1).max(42).default(12).describe("返回多少条摘要"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, sort, page, limit, adult }) =>
      run(async () => {
        const data = await client.communityList({ page: page ?? 1, type: sort, filter: query, adult });
        const posts: Record<string, any>[] = data.info ?? [];
        const lines = [
          `🔍 搜索「${query}」· ${sort === "like" ? "按热度" : "按时间"} · 第 ${page ?? 1} 页`,
          `命中约 ${data.len ?? "?"} 条 · 本页 ${posts.length} 条 · over=${data.over}`,
          "",
          ...posts.slice(0, limit).map((post, index) => postLine(post, index + 1)),
        ];
        if (!posts.length) {
          lines.push("（没有匹配的帖子）", "提示：关键词太长或带空格会搜不到，试试只保留一个核心词。");
        } else if (posts.length > limit) {
          lines.push("", `…还有 ${posts.length - limit} 条未展示（调大 limit 或用 page 翻页）`);
        }
        lines.push("", `帖子 ID：${posts.slice(0, limit).map((p) => p.id).join(", ")}`);
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_read_post",
    {
      title: "看帖子与评论",
      description:
        "读取一个帖子的完整内容（正文、图片、模糊标记、点赞/回复数）和第一页评论（含楼中楼预览）。" +
        "评论里 `reply_id=-1` 是顶层评论；要看完整楼中楼用 noy_read_comment_replies。" +
        "正文里的 `[noygirl:yeah]` 是表情包代码、`NID123` 是书籍引用，都是纯文本存储、前端渲染。",
      inputSchema: {
        post_id: z.coerce.number().int().positive().describe("帖子 ID（社区列表里的 id）"),
        comment_limit: z.number().int().min(0).max(60).default(15).describe("展示多少条评论（0 = 只看帖子）"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ post_id, comment_limit, adult }) =>
      run(async () => {
        let payload: Record<string, any>;
        try {
          payload = await client.postDetail(post_id, adult);
        } catch (err) {
          if (err instanceof NoyApiError && err.status === "not_found") {
            return `🕳 帖子 #${post_id} 不存在：可能已被作者删除，或从未有过这个 ID。`;
          }
          throw err;
        }
        const data = payload.data ?? {};
        const post = data.post ?? {};
        const comments: Record<string, any>[] = data.comments ?? [];
        const spoiler = String(post.spoiler ?? "");
        const lines = [
          `📄 #${post.id} 《${post.title}》`,
          `@${post.username}（UID ${post.uid}） · ${fmtTime(post.time)} · ${post.area ?? "?"} · ${post.platform ?? "?"}`,
          `赞 ${post.like} · 回复 ${post.reply} · 评论 ${data.comment_count ?? comments.length}（置顶 ${data.top_count ?? 0}）` +
            (post.is_like ? " · 我已赞" : ""),
          `图片 ${post.image?.length ?? 0} 张${spoiler ? `（${spoiler.split(",").length} 张被服务端标记为需模糊，作者无法控制）` : ""}` +
            (post.image?.length
              ? `\n${post.image.map((p: string) => client.bucketImageUrl(p) ?? p).join("\n")}` +
                "\n⚠️ 图床有防盗链：直接抓这些 URL 会 403，要看图请用 noy_download_image 下载到本地"
              : ""),
          `有效期：${fmtUntil(post.expired)}${post.edit ? ` · 最后编辑 ${fmtTime(post.edit)}` : ""}`,
          "",
          "正文：",
          String(post.content ?? "").trim() || "（空）",
        ];

        if (comment_limit > 0 && comments.length > 0) {
          lines.push("", `评论（显示 ${Math.min(comment_limit, comments.length)}/${comments.length}）：`);
          for (const [i, comment] of comments.slice(0, comment_limit).entries()) {
            lines.push(commentLine(comment, i + 1));
            const replies: Record<string, any>[] = comment.replies ?? [];
            for (const reply of replies.slice(0, 3)) {
              lines.push(`     ↳ rid ${reply.rid} @${reply.username}：${clip(String(reply.content ?? ""), 160)}`);
            }
            if ((comment.reply_num ?? 0) > replies.length || comment.reply_more) {
              lines.push(`     ↳ …还有 ${Math.max(0, (comment.reply_num ?? 0) - replies.length)} 条（用 noy_read_comment_replies）`);
            }
          }
        } else if (comments.length === 0) {
          lines.push("", "（还没有评论）");
        } else if (comment_limit === 0) {
          lines.push("", `（本页共 ${comments.length} 条评论，已按参数跳过；用 comment_limit 查看）`);
        }
        if (comment_limit > 0 && comments.length > comment_limit) {
          lines.push("", `（本页共 ${comments.length} 条评论，还有 ${comments.length - comment_limit} 条未展示：调大 comment_limit）`);
        }

        lines.push(
          "",
          `下一步：发评论用 noy_comment(post_id=${post.id}, text=…)；回复某条评论时带上 reply_to_rid=<rid>。`,
        );
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_read_comment_replies",
    {
      title: "看楼中楼",
      description:
        "读取某条评论下的全部回复（楼中楼），按时间倒序。评论详情接口通常已内联前几条，这里用于「加载更多」。" +
        "root_id 是根评论的 rid，reply_id 指向被回复的那一条。",
      inputSchema: {
        post_id: z.coerce.number().int().positive(),
        rid: z.coerce.number().int().positive().describe("根评论的 rid"),
        page: pageParam,
        limit: z.number().int().min(1).max(80).default(20),
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ post_id, rid, page, limit, adult }) =>
      run(async () => {
        const payload = await client.commentReplies(post_id, rid, page ?? 1, adult);
        const data = payload.data ?? {};
        const replies: Record<string, any>[] = data.replies ?? [];
        const lines = [
          `💬 #${post_id} 的评论 rid ${rid}：共 ${data.count ?? replies.length} 条回复 · 第 ${data.page ?? 1} 页 · over=${data.over}`,
          "",
          ...replies.slice(0, limit).map((reply, i) => commentLine(reply, i + 1)),
        ];
        if (replies.length > limit) lines.push(`…还有 ${replies.length - limit} 条未展示`);
        if (replies.length === 0) lines.push("（没有回复）");
        lines.push(
          "",
          "字段：`reply_id` = 被回复的那条评论的 rid；`root_id` = 根评论 rid（发楼中楼时把 reply_id 设为目标的 rid）。",
        );
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_inbox",
    {
      title: "讯息（未读数 / 评论回覆 / 社區回覆 / 系統訊息）",
      description:
        "读取站内讯息。kind=count 只取未读计数（最省，适合轮询）；kind=comment 是「书籍评论的回覆」；" +
        "kind=community 是「我参与过的帖子下的回复流」——它不是严格的「别人回复我」，需要自己按 cid 过滤自己的帖子。" +
        "站内没有「标记已读」接口：打开消息页即自动已读。",
      inputSchema: {
        kind: z
          .enum(["count", "comment", "community", "system"])
          .default("count")
          .describe("count = 未读数；comment / community / system = 三类消息列表"),
        page: pageParam,
        limit: z.number().int().min(1).max(80).default(12),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ kind, page, limit }) =>
      run(async () => {
        if (kind === "count") {
          const count = (await client.msgCount()).count ?? {};
          return [
            `📬 未读：全部 ${count.all ?? 0}`,
            `- 評論回覆（书籍）${count.comment_reply ?? 0}`,
            `- 社區回覆（帖子）${count.community_reply ?? 0}`,
            `- 系統訊息 ${count.sys_msg ?? 0}`,
            "",
            "提示：站内没有 mark-as-read 接口，打开消息页即视为已读。",
          ].join("\n");
        }

        const type = kind === "comment" ? "reply" : kind === "community" ? "community_reply" : "sysmsg";
        const payload = await client.messages({ type, page: page ?? 1 });

        if (type === "reply") {
          const block = payload.reply ?? {};
          const books: Record<string, any> = block.book ?? {};
          const items: Record<string, any>[] = block.comment ?? [];
          const lines = [
            `📖 书籍评论的回覆：共 ${block.count ?? items.length} 条 · 本页 ${items.length} · 第 ${page ?? 1} 页`,
            "",
            ...items.slice(0, limit).map((item, i) => {
              const book = books[String(item.bid)];
              return [
                `${i + 1}. @${item.username}（${item.area ?? "?"}）${fmtTime(item.time)} · 《${clip(String(book?.Bookname ?? "已删除"), 30)}》bid ${item.bid}`,
                `   回复 @${item.reply ? `评论 ${item.reply}` : "?"}：${clip(String(item.reply_text ?? ""), 80) || "—"}`,
                `   ${clip(String(item.content ?? ""), 300)}`,
              ].join("\n");
            }),
          ];
          lines.push("", `cid（书籍评论 ID）：${items.slice(0, limit).map((i) => i.cid).join(", ")}`);
          return lines.join("\n");
        }

        if (type === "community_reply") {
          const block = payload.community_reply ?? {};
          const posts: Record<string, any> = block.community ?? {};
          const items: Record<string, any>[] = block.community_reply ?? [];
          const lines = [
            `💬 社區回覆：共 ${block.count ?? items.length} 条 · 本页 ${items.length} · 第 ${page ?? 1} 页`,
            "⚠️ 这是「我参与过的帖子的回复流」，不全是别人回复我；要判断谁回了我，按 cid 匹配自己的帖子。",
            "",
            ...items.slice(0, limit).map((item, i) => {
              const post = posts[String(item.cid)];
              const top = item.reply === -1;
              return [
                `${i + 1}. @${item.username}（${item.area ?? "?"}）${fmtTime(item.time)} · 《${clip(String(post?.title ?? "已删除"), 30)}》#${item.cid}`,
                top ? `   ${clip(String(item.content ?? ""), 300)}` : `   回复 ${item.reply}（${clip(String(item.reply_text ?? ""), 60) || "—"}）：${clip(String(item.content ?? ""), 300)}`,
              ].join("\n");
            }),
          ];
          return lines.join("\n");
        }

        const block = payload.sysmsg ?? {};
        const items: Record<string, any>[] = block.msg ?? [];
        return [
          `🔔 系統訊息：count ${block.count ?? 0} · len ${block.len ?? 0} · 本页 ${items.length} 条`,
          items.length === 0
            ? "（没有系统消息，这个账号一直是空数组，条目字段结构未知）"
            : json(items.slice(0, limit)),
        ].join("\n");
      }),
  );

  server.registerTool(
    "noy_signin_status",
    {
      title: "签到记录",
      description:
        "查今天是否已签到、连续天数、最近记录。每天 00:00（UTC+8）重置；今天没签时 `continuous` 返回 -1（不是 0）。" +
        "只读；要真的签到用 noy_checkin。",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const record = await client.signinRecord();
        const rows: Record<string, any>[] = record.data ?? [];
        const lines = [
          `📅 今天${record.today ? "已签到 ✅" : "还没签到 ❌"}`,
          `连续天数：${record.today ? record.continuous : "—（没签，接口返回 " + record.continuous + "）"}`,
          "",
          "最近记录：",
          ...rows.map((r, i) => `${i + 1}. ${String(r.time).slice(0, 10)} · 连续 ${r.continuous} 天 · 星期 ${r.weekday}`),
        ];
        if (!record.today) lines.push("", "→ 用 noy_checkin 可以立刻签到（写操作）。");
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_download_image",
    {
      title: "下载图片到本地（agent 读图用）",
      description:
        "把社区图片下载到本地并返回绝对路径。\n" +
        "⚠️ 图床有**防盗链**：直接把 URL 交给模型或脚本去抓会返回 403（浏览器能看是因为自动带了 Referer）。\n" +
        "本工具会自动带 Referer / Origin，并校验只下载本站图片。\n" +
        "`source` 支持完整 URL、`image/xxx.webp`、`avatar/xxx.webp`、`bg/xxx.webp`，或裸文件名（默认按 image/ 处理）。\n" +
        "想让模型直接看到图，传 `inline=true`（返回 MCP image 内容，会占上下文，大图慎用）。",
      inputSchema: {
        source: z.string().min(1).describe("图片地址或路径"),
        inline: z.boolean().default(false).describe("是否把图片本身作为 image 内容返回"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ source, inline }) => {
      try {
        const { buffer, mimeType, url } = await client.downloadImage(source);
        const pathname = new URL(url).pathname;
        const hash = createHash("sha1").update(buffer).digest("hex").slice(0, 12);
        const filePath = join(cfg.imageCacheDir, `${hash}-${basename(pathname) || `image${extname(pathname) || ".img"}`}`);
        await mkdir(cfg.imageCacheDir, { recursive: true, mode: 0o700 });
        await writeFile(filePath, buffer, { mode: 0o600 });
        const pruned = await cleanupImageCache(cfg);

        const lines = [
          `🖼 已下载：${(buffer.byteLength / 1024).toFixed(1)} KB · ${mimeType}`,
          `本地路径：${filePath}`,
          `原始地址：${url}`,
        ];
        if (pruned && pruned.removed > 0) {
          lines.push(`🧹 已清理 ${pruned.removed} 个超过 ${cfg.imageCacheMaxAgeDays} 天的过期缓存`);
        }
        lines.push(
          "",
          "直接把上面的本地路径作为附件读入即可看图；也可以再调一次 noy_download_image(inline=true)。",
        );
        const text = lines.join("\n");

        if (!inline) return okText(text);
        if (buffer.byteLength > 8 * 1024 * 1024) {
          return okText(`${text}\n（图片超过 8 MB，已跳过 inline，请用本地路径读）`);
        }
        return { content: [{ type: "text", text }, { type: "image", data: buffer.toString("base64"), mimeType }] };
      } catch (err) {
        return failText(describeError(err));
      }
    },
  );

  server.registerTool(
    "noy_book_detail",
    {
      title: "漫画详情（含章节与首屏评论）",
      description:
        "读取一部漫画的完整资料：书名、作者、标签、简介、评分、收藏、章节列表（按分类）、售价、同类推荐，" +
        "以及首屏评论和评论总数。\n" +
        "章节列表已经内联在详情里，不需要单独请求；想看更多评论用 noy_book_comments。\n" +
        "注意：这是 **GET** 接口（社区那套是 POST），并且未登录会返回 `status: login`。",
      inputSchema: {
        bid: z.coerce.number().int().positive().describe("书籍 ID（Bid，例如 54485）"),
        comment_limit: z.number().int().min(0).max(20).default(6).describe("展示多少条评论（0 = 只显示条数）"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ bid, comment_limit, adult }) =>
      run(async () => {
        const payload = await client.bookDetail(bid, adult);
        const book: Record<string, any> = payload.book ?? {};
        const info: Record<string, any> = book.info ?? {};
        const comments: Record<string, any>[] = payload.comment?.data ?? [];
        const recommend: Record<string, any>[] = book.recommend ?? [];
        const points: Record<string, any> = payload.points ?? {};

        const lines = [
          `📖 ${bookDetailLine(info)}`,
          "",
          ...chapterOverview(payload.chapters),
        ];
        if (info.Description) lines.push("", `简介：${clip(String(info.Description), 300)}`);
        if (points.book_price !== undefined) {
          lines.push("", `💰 售价 ${points.book_price} 积分${Number(points.book_price) === 0 ? "（免费）" : ""}`);
        }
        if (recommend.length) {
          lines.push("", `🔎 相关推荐 ${recommend.length} 部${recommend.length > 5 ? "（显示前 5）" : ""}：`);
          for (const item of recommend.slice(0, 5)) {
            lines.push(`- 《${item.bookname}》Bid ${item.bid} · ${item.author || "—"} · ${item.views ?? 0} 浏览`);
          }
        }

        const total = payload.comment?.count ?? comments.length;
        if (comment_limit > 0 && comments.length) {
          const pinned = comments.filter((c) => Number(c.uid) === 0 || c.area === "官方公告").length;
          lines.push(
            "",
            `💬 评论 ${total} 条（首屏 ${comments.length} 条${pinned ? `，含 ${pinned} 条官方置顶` : ""}，显示前 ${Math.min(comment_limit, comments.length)} 条）：`,
          );
          for (const [i, comment] of comments.slice(0, comment_limit).entries()) {
            lines.push(commentLine(comment, i + 1));
            const replies: Record<string, any>[] = comment.replies ?? [];
            for (const reply of replies.slice(0, 2)) {
              lines.push(`     ↳ @${reply.username}：${clip(String(reply.content ?? ""), 120)}`);
            }
          }
        } else {
          lines.push("", `💬 评论 ${total} 条`);
        }

        lines.push("", `下一步：看全部评论 noy_book_comments(bid=${info.Bid ?? bid})；书籍引用写进帖子用 \`NID${info.Bid ?? bid}\`。`);
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_book_comments",
    {
      title: "漫画评论列表",
      description:
        "分页读取一部漫画下的评论（结构与帖子评论一致，但主键字段叫 cid 而不是 rid）。" +
        "评论里的 `[noygirl:yeah]` 是表情包代码；楼中楼回复在 `replies` 里。用 `over` 判断是否到底。",
      inputSchema: {
        bid: z.coerce.number().int().positive().describe("书籍 ID（Bid）"),
        page: pageParam,
        limit: z.number().int().min(1).max(20).default(10).describe("返回多少条"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ bid, page, limit, adult }) =>
      run(async () => {
        const payload = await client.bookComments(bid, page ?? 1, adult);
        const data: Record<string, any> = payload.data ?? {};
        const comments: Record<string, any>[] = data.comments ?? [];
        const lines = [
          `💬 Bid ${bid} 的评论 · 第 ${data.page ?? page ?? 1} 页 · 本页 ${comments.length} 条 · over=${data.over}`,
          "",
          ...comments.slice(0, limit).map((comment, i) => commentLine(comment, i + 1)),
        ];
        if (!comments.length) lines.push("（没有更多评论）");
        if (comments.length > limit) lines.push(`…还有 ${comments.length - limit} 条未展示（调大 limit）`);
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_list_badges",
    {
      title: "徽章列表",
      description:
        "列出账号可用的全部徽章和佩戴状态（真实徽章 ID 在这里，userinfo 里的 Id 恒为 0）。" +
        "要改佩戴状态用 noy_set_badge，不要直接调接口（它不校验 ID，会写脏值）。",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const payload = await client.badges();
        const all: Record<string, any>[] = payload.data ?? [];
        const wearing = new Set<string>((payload.show ?? []).map(String));
        const lines = [
          `🎖 徽章 ${all.length} 枚，佩戴中 ${wearing.size} 枚（顺序 = 佩戴顺序）`,
          "",
          ...all.map(
            (badge) =>
              `- #${badge.Id} ${badge.Name}${wearing.has(String(badge.Id)) ? " ✅" : ""}\n  ${clip(String(badge.Des ?? ""), 100)}`,
          ),
        ];
        if (wearing.size === 0) lines.push("", "（当前没有佩戴任何徽章）");
        return lines.join("\n");
      }),
  );

  // ------------------------------------------------------------------ 收藏

  server.registerTool(
    "noy_list_favorites",
    {
      title: "收藏列表",
      description:
        "列出当前账号的收藏。class 为空串 = 全部，default = 未分类，自定义分类用 noy_list_favorite_classes 返回的 id，stream = 動畫收藏。" +
        "可用 filter 按关键词筛选，返回 count 为当前筛选下总数。增删调用 noy_favorite_book，移动分类用 noy_move_favorites。",
      inputSchema: {
        class: z.string().default("").describe('分类："" 全部 / "default" 未分类 / "stream" 動畫收藏 / 自定义分类 id'),
        page: pageParam,
        filter: z.string().default("").describe("关键词筛选"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ class: cls, page, filter, adult }) =>
      run(async () => {
        const pageNo = page ?? 1;
        if (cls === "stream") {
          const payload = await client.favoritesStream(pageNo, 1, adult);
          const items: Record<string, any>[] = payload.data ?? [];
          const total = Number(payload.count ?? items.length);
          const lines = [`🎬 動畫收藏 · 第 ${pageNo} 页 · 本页 ${items.length} 部 · 总数 ${total}`, ""];
          if (!items.length) lines.push("（还没有收藏任何動畫）");
          for (const [i, item] of items.entries()) lines.push(streamLine(item, i + 1));
          if (total > pageNo * 20) lines.push("", `下一页：noy_list_favorites(class="stream", page=${pageNo + 1})`);
          return lines.join("\n");
        }
        const payload = await client.favorites({ page: pageNo, class: cls, filter, adult });
        const books: Record<string, any>[] = payload.data ?? [];
        const total = Number(payload.count ?? books.length);
        const label = cls === "" || cls === "all" ? "全部" : cls === "default" ? "未分类" : `分类 ${cls}`;
        const lines = [`⭐ 收藏（${label}）· 第 ${pageNo} 页 · 本页 ${books.length} 部 · 总数 ${total}`, ""];
        if (!books.length) lines.push("（没有收藏）");
        for (const [i, book] of books.entries()) lines.push(bookLine(book, i + 1));
        if (filter) lines.push("", `已按关键词「${filter}」筛选`);
        if (total > pageNo * 20) lines.push("", `还有更多，下一页：noy_list_favorites(class="${cls}", page=${pageNo + 1})`);
        lines.push("", "下一步：增删收藏用 noy_favorite_book；查看分类用 noy_list_favorite_classes。");
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_list_favorite_classes",
    {
      title: "收藏分类列表",
      description:
        "列出当前账号的收藏分类（只返回自定义分类；全部 / 未分类 / 動畫是内置伪分类，不在返回里）。" +
        "用 noy_manage_favorite_class 增删改分类，用 noy_move_favorites 把收藏移到分类。",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const payload = await client.favoriteClasses();
        const classes: Record<string, any>[] = payload.data ?? [];
        const lines = [`🗂 收藏分类 ${classes.length} 个（内置：all 全部 / default 未分类 / stream 動畫）`, ""];
        if (!classes.length) lines.push("（还没有自定义分类）");
        for (const [i, item] of classes.entries()) lines.push(`${i + 1}. ${item.name}（id=${item.id}）`);
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_favorite_updates",
    {
      title: "查收藏章节更新",
      description: "批量查询书籍是否有新章节更新（1~20 个 Bid，对应 /api/v4/favorites/chapter_updates，JSON 请求体）。",
      inputSchema: {
        bids: z.array(z.coerce.number().int().positive()).min(1).max(20).describe("1~20 个书籍 Bid"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ bids }) =>
      run(async () => {
        const payload = await client.favoriteChapterUpdates(bids);
        const data: Record<string, any>[] = payload.data ?? [];
        const lines = [`🔔 查询 ${bids.length} 部收藏的章节更新：`, ""];
        for (const item of data) lines.push(`- Bid ${item.bid}：${item.has_update ? "🆕 有更新" : "无更新"}`);
        if (!data.length) lines.push("（没有返回更新状态）");
        return lines.join("\n");
      }),
  );

  // ------------------------------------------------------------------ 推送 / 阅读 / 历史

  server.registerTool(
    "noy_list_push",
    {
      title: "推送 / 更新列表",
      description: "读取收藏作品的更新推送列表（all 全部 / unread 未读）。标记已读用 noy_mark_push_read(comic_id)。",
      inputSchema: {
        kind: z.enum(["all", "unread"]).default("all").describe("all 全部 / unread 未读"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ kind }) =>
      run(async () => {
        const payload = await client.pushList(kind);
        const items: Record<string, any>[] = payload.data ?? [];
        const lines = [`📬 推送列表（${kind === "unread" ? "未读" : "全部"}）· ${items.length} 条`, ""];
        if (!items.length) lines.push("（当前没有推送 / 更新提醒）");
        for (const item of items) {
          lines.push(
            `- Bid ${item.bid} 《${clip(String(item.name ?? "?"), 40)}》 · update_id ${item.update_id ?? "?"} · ${fmtTime(item.create_time)}`,
          );
        }
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_reading_progress",
    {
      title: "读取云端阅读进度",
      description: "读取某本书在服务端的云端阅读进度（无进度时 has_data=false）。上传进度用 noy_sync_reading。",
      inputSchema: {
        bid: z.coerce.number().int().positive().describe("书籍 ID（Bid）"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ bid }) =>
      run(async () => {
        const payload = await client.readingProgress(bid);
        if (!payload.has_data || !payload.data) {
          return `📖 Bid ${bid}：云端没有阅读进度（has_data=false）${payload.msg ? ` · ${payload.msg}` : ""}${payload.sync_time ? ` · 服务端时间 ${fmtTime(payload.sync_time)}` : ""}`;
        }
        const data: Record<string, any> = payload.data;
        return `📖 Bid ${bid} 的云端阅读进度：chapter_id=${data.chapter_id ?? "?"} · 更新于 ${fmtTime(data.updated_at)}`;
      }),
  );

  server.registerTool(
    "noy_list_history",
    {
      title: "浏览历史",
      description: "分页读取浏览历史（start 是偏移量，第一页传 0；每页 20 条，返回不足 20 条表示到底）。清空历史用 noy_clear_history。",
      inputSchema: {
        start: z.coerce.number().int().min(0).default(0).describe("偏移量（已加载条数），第一页传 0"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ start }) =>
      run(async () => {
        const payload = await client.history(start);
        const books: Record<string, any>[] = payload.data ?? [];
        const lines = [`🕘 浏览历史（偏移 ${start}）· 本页 ${books.length} 条${books.length < 20 ? " · 已到底" : ""}`, ""];
        if (!books.length) lines.push("（没有浏览记录）");
        for (const [i, book] of books.entries()) lines.push(bookLine(book, i + 1));
        if (books.length >= 20) lines.push("", `下一页：noy_list_history(start=${start + books.length})`);
        lines.push("", "清空全部历史用 noy_clear_history(confirm=true)（不可恢复）。");
        return lines.join("\n");
      }),
  );

  // ------------------------------------------------------------------ 积分 / 商店

  server.registerTool(
    "noy_list_point_records",
    {
      title: "积分流水",
      description: "分页读取积分记录（每页 40 条，没有 count/over，返回不足 40 条表示到底）。value 单位是 1/100 积分，工具会换算成 +1.00 / -1.00 展示。",
      inputSchema: { page: pageParam },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ page }) =>
      run(async () => {
        const pageNo = page ?? 1;
        const payload = await client.pointRecords(pageNo);
        const records: Record<string, any>[] = payload.data ?? [];
        const lines = [`🧾 积分流水 · 第 ${pageNo} 页 · 本页 ${records.length} 条${records.length < 40 ? " · 已到底" : ""}`, ""];
        if (!records.length) lines.push("（还没有积分记录）");
        for (const record of records) {
          lines.push(
            `- ${fmtTime(record.time)} · ${pointsText(Number(record.value ?? 0))} · ${record.comment ?? "—"}（记录 #${record.id}）`,
          );
        }
        if (records.length >= 40) lines.push("", `下一页：noy_list_point_records(page=${pageNo + 1})`);
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_list_store_items",
    {
      title: "积分商店商品",
      description:
        "列出积分商店商品（每页约 40 条）。price 单位是 1/100 积分，工具换算成积分显示；amount=-1 表示不限量，>=0 表示剩余库存。" +
        "还会显示已拥有的流媒体到期时间和额外注册名额数量。购买用 noy_buy_store_item(id, confirm=true)。",
      inputSchema: { page: pageParam },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ page }) =>
      run(async () => {
        const pageNo = page ?? 1;
        const payload = await client.storeList(pageNo);
        const items: Record<string, any>[] = payload.data ?? [];
        const time: Record<string, any> = payload.time ?? {};
        const lines = [`🛒 积分商店 · 第 ${pageNo} 页 · 本页 ${items.length} 件 · 共 ${payload.len ?? "?"} 件`, ""];
        if (!items.length) lines.push("（没有更多商品）");
        for (const item of items) {
          const price = (Number(item.price ?? 0) / 100).toFixed(2);
          const amount = Number(item.amount);
          const stock = amount < 0 ? "不限量" : `剩余 ${amount}`;
          lines.push(`- #${item.id} ${item.name} · 价格 ${price} 积分 · ${stock}`);
          if (item.des) lines.push(`  ${clip(String(item.des), 120)}`);
          if (item.id === 1 && Number(time["1"] ?? 0) > 0) lines.push(`  ✅ 已拥有流媒体权限，到期 ${fmtTime(time["1"])}`);
          if (item.id === 2 && Number(time["2"] ?? 0) > 0) lines.push(`  已拥有额外注册名额：${time["2"]}`);
        }
        if (Array.isArray(payload.buy) && payload.buy.length) lines.push("", `buy 列表：${payload.buy.join(", ")}`);
        lines.push("", "购买用 noy_buy_store_item(id=..., confirm=true)；价格单位 1/100 积分（工具已换算成积分）。");
        return lines.join("\n");
      }),
  );

  // ------------------------------------------------------------------ 搜索 / 分类 / 榜单

  server.registerTool(
    "noy_search_books",
    {
      title: "搜索书籍 / 動畫",
      description:
        "搜索漫画书籍与動畫（/api/v4/search/fetch），不搜社区帖子（搜帖子用 noy_search_posts）。" +
        "mode=default 综合 / tag 标签（支持空格分隔多个标签）/ author 作者；sort=default/views/favorites/rating；" +
        "type=all/book/stream；finished=all/true(已完结)/false(连载中)。",
      inputSchema: {
        query: z.string().min(1).describe("搜索关键词"),
        mode: z.enum(["default", "tag", "author"]).default("default"),
        sort: z.enum(["default", "views", "favorites", "rating"]).default("default"),
        type: z.enum(["all", "book", "stream"]).default("all"),
        finished: z.enum(["all", "true", "false"]).default("all"),
        page: pageParam,
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, mode, sort, type, finished, page, adult }) =>
      run(async () => {
        const pageNo = page ?? 1;
        const payload = await client.searchBooks({ value: query, mode, sort, type, finished, page: pageNo, adult });
        const items: Record<string, any>[] = payload.data ?? [];
        const total = Number(payload.count ?? items.length);
        const lines = [
          `🔍 搜索「${query}」（mode=${mode} sort=${sort} type=${type} finished=${finished}）· 第 ${pageNo} 页 · 本页 ${items.length} 条 · 共 ${total} 条`,
          "",
        ];
        if (!items.length) lines.push("（没有找到相关内容）");
        for (const [i, item] of items.entries()) {
          const idLabel = item.source === "stream" ? `動畫 sid ${Math.abs(Number(item.id))}` : `Bid ${item.id}`;
          const tags = Array.isArray(item.tags) ? item.tags.join("/") : "";
          lines.push(
            `${i + 1}. ${idLabel} 《${clip(String(item.name ?? "?"), 40)}》 · ${item.author || "—"} · ${tags || "无标签"} · ${item.views ?? 0} 浏览 · ${item.favorites ?? 0} 收藏${item.adult === 1 ? " · R18" : ""}`,
          );
        }
        if (total > pageNo * 20) lines.push("", `下一页：noy_search_books(query="${query}", mode="${mode}", page=${pageNo + 1})`);
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_list_tags",
    {
      title: "分类标签列表",
      description: "列出首页/分类页的标签卡片（/api/bigtaglist）。按标签找书用 noy_search_books(query=标签词, mode=\"tag\")。",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const payload = await client.bigTagList();
        const tags: Record<string, any>[] = payload.data ?? [];
        const lines = [`🏷 分类标签 ${tags.length} 个`, ""];
        if (!tags.length) lines.push("（没有分类数据）");
        for (const tag of tags) {
          const search = Array.isArray(tag.search) && tag.search.length ? ` → 搜索词：${tag.search.join(" ")}` : "";
          lines.push(`- ${tag.tag}${search}${tag.cover ? ` · 封面 Bid ${tag.cover}` : ""}`);
        }
        lines.push("", '按标签看内容：noy_search_books(query="标签词", mode="tag")。');
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_browse_books",
    {
      title: "最新 / 榜单 / 推荐书籍",
      description:
        "浏览书籍列表或排行榜。view=latest 最新书籍（配合 sort=new/views/favorites/rating 与 finished=all/true/false）；" +
        "read_rank 阅读榜 / fav_rank 收藏榜（period=day/week/moon）；proportion 高质榜；recommend 收藏推荐；random 随机 20 本。",
      inputSchema: {
        view: z.enum(["latest", "read_rank", "fav_rank", "proportion", "recommend", "random"]).default("latest"),
        sort: z.enum(["new", "views", "favorites", "rating"]).default("new").describe("仅 view=latest 使用"),
        finished: z.enum(["all", "true", "false"]).default("all").describe("仅 view=latest 使用；true=已完结 false=连载中"),
        period: z.enum(["day", "week", "moon"]).default("day").describe("仅榜单使用；moon 是月榜（不是 month）"),
        page: pageParam,
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ view, sort, finished, period, page, adult }) =>
      run(async () => {
        const pageNo = page ?? 1;
        let label = "";
        let books: Record<string, any>[] = [];
        let total: number | null = null;
        let paging = true;
        if (view === "latest") {
          label = `最新 / 书籍列表（sort=${sort}${finished === "all" ? "" : ` finished=${finished}`}）`;
          const payload = await client.bookList(pageNo, sort, finished === "all" ? "" : finished, adult);
          books = payload.info ?? [];
          total = Number(payload.len ?? books.length);
        } else if (view === "random") {
          label = "随机推荐";
          const payload = await client.randomBooks(adult);
          books = payload.data ?? [];
          paging = false;
        } else if (view === "read_rank") {
          label = `阅读排行榜（${PERIOD_LABEL[period]}）`;
          const payload = await client.readLeaderboard(pageNo, period, adult);
          books = payload.info ?? [];
          total = Number(payload.len ?? books.length);
        } else if (view === "fav_rank") {
          label = `收藏排行榜（${PERIOD_LABEL[period]}）`;
          const payload = await client.favLeaderboard(pageNo, period, adult);
          books = payload.info ?? [];
          total = Number(payload.len ?? books.length);
        } else if (view === "proportion") {
          label = "高质排行榜";
          const payload = await client.proportion(pageNo, adult);
          books = payload.info ?? [];
          total = Number(payload.len ?? books.length);
        } else {
          label = "收藏推荐";
          const payload = await client.favoritesRecommend(pageNo, adult);
          books = payload.info ?? [];
          total = Number(payload.len ?? books.length);
        }
        const lines = [`📚 ${label} · 第 ${pageNo} 页 · 本页 ${books.length} 部${total !== null ? ` · len ${total}` : ""}`, ""];
        if (!books.length) lines.push("（没有内容）");
        for (const [i, book] of books.entries()) lines.push(bookLine(book, i + 1));
        if (paging && total !== null && total > pageNo * 20) {
          lines.push("", `下一页：noy_browse_books(view="${view}", page=${pageNo + 1})`);
        }
        return lines.join("\n");
      }),
  );

  // ------------------------------------------------------------------ 動畫

  server.registerTool(
    "noy_list_streams",
    {
      title: "動畫 / 流媒體列表",
      description: "列出動畫（/api/v3/stream_list）。需要流媒体观看权限；无权限时接口返回 noAccess，工具会提示去积分商店兑换。",
      inputSchema: { page: pageParam, adult: adultParam },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ page, adult }) =>
      run(async () => {
        const pageNo = page ?? 1;
        let payload: Record<string, any>;
        try {
          payload = await client.streamList(pageNo, 1, adult);
        } catch (err) {
          if (err instanceof NoyApiError && err.status === "noAccess") {
            return "🔒 当前账号没有流媒体观看权限（status=noAccess）。可以在积分商店兑换：先 noy_list_store_items 看商品，再 noy_buy_store_item(id, confirm=true)。";
          }
          throw err;
        }
        const items: Record<string, any>[] = payload.data ?? [];
        const total = Number(payload.len ?? items.length);
        const lines = [`📺 動畫列表 · 第 ${pageNo} 页 · 本页 ${items.length} 部 · 总数 ${total}`, ""];
        if (!items.length) lines.push("（没有動畫）");
        for (const [i, item] of items.entries()) lines.push(streamLine(item, i + 1));
        if (total > pageNo * 20) lines.push("", `下一页：noy_list_streams(page=${pageNo + 1})`);
        lines.push("", "看详情用 noy_stream_detail(sid=...)。");
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_stream_detail",
    {
      title: "動畫详情 / 播放 hash",
      description:
        "读取動畫详情（/api/v3/stream_info）；传 hash_page 时额外获取该集的播放 hash（/api/v3/get_stream_hash）。" +
        "需要流媒体观看权限。切换收藏用 noy_toggle_stream_favorite(sid)。",
      inputSchema: {
        sid: z.coerce.number().int().positive().describe("動畫 ID（sid）"),
        version: z.coerce.number().int().min(0).optional().describe("可选版本号（来自上次详情）"),
        hash_page: z.coerce.number().int().positive().optional().describe("若传则附带该集的播放 hash"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ sid, version, hash_page, adult }) =>
      run(async () => {
        let payload: Record<string, any>;
        try {
          payload = await client.streamInfo(sid, version, adult);
        } catch (err) {
          if (err instanceof NoyApiError && err.status === "noAccess") {
            return "🔒 当前账号没有流媒体观看权限（status=noAccess）。可以在积分商店兑换：先 noy_list_store_items 看商品，再 noy_buy_store_item(id, confirm=true)。";
          }
          throw err;
        }
        const info: Record<string, any> = payload.data ?? {};
        const lines = [
          `📺 sid ${info.sid ?? sid} 《${info.name ?? "?"}》 · ${info.count ?? "?"} 集 · version ${info.version ?? "?"}${info.f ? " · 已收藏" : ""}`,
          `播放 ${info.views ?? 0} · 收藏 ${info.favorites ?? 0}${info.up_time ? ` · 更新 ${fmtTime(info.up_time)}` : ""}`,
        ];
        if (info.tags) lines.push(`标签 ${info.tags}`);
        if (info.des) lines.push("", `简介：${clip(String(info.des), 300)}`);
        const series: Record<string, any>[] = Array.isArray(info.series) ? info.series : [];
        if (series.length) {
          lines.push("", `系列 / 集列表 ${series.length} 项：`);
          for (const item of series.slice(0, 12)) {
            lines.push(`- id ${item.id} sid ${item.sid} · sort ${item.sort ?? "?"} · ${item.path ?? "—"} · ${fmtTime(item.created_at)}`);
          }
          if (series.length > 12) lines.push(`…还有 ${series.length - 12} 项`);
        }
        if (info.domain) lines.push("", `媒体域名：${info.domain}`);
        if (hash_page !== undefined) {
          try {
            const hashed = await client.streamHash(sid, hash_page, adult);
            lines.push("", `播放 hash（page=${hash_page}）：${hashed.hash ?? "—"}`);
          } catch (err) {
            if (err instanceof NoyApiError && err.status === "noAccess") lines.push("", "播放 hash：当前没有流媒体权限（noAccess）");
            else throw err;
          }
        } else {
          lines.push("", `要取某集播放 hash：noy_stream_detail(sid=${info.sid ?? sid}, hash_page=1)；收藏切换用 noy_toggle_stream_favorite(sid=...)。`);
        }
        return lines.join("\n");
      }),
  );
}
