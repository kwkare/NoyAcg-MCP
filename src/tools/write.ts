import { readFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NoyApiError, NoyError } from "../errors.js";
import { audit } from "../log.js";
import { clip, fmtTime, json, run } from "../format.js";
import { analyzeStickers, suggestStickers } from "../stickers.js";
import { adultParam, pageParam, type ToolContext } from "./read.js";

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_IMAGES = 9;
const POST_IMAGE_LIMIT = 3 * 1024 * 1024;

/** 按 UTF-16 单元计数，不去除空格。 */
function checkTextLength(value: string, field: string, limit: number): void {
  if (value.length > limit) {
    throw new NoyError(`${field}超过 ${limit} 字符限制：当前 ${value.length} 字符（空格计入；按 UTF-16 计数）。请缩短后重试。`);
  }
}

async function checkImageSize(filePath: string, maxBytes: number, postImage: boolean): Promise<void> {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) throw new NoyError(`找不到文件：${filePath}`);
  if (info.size > maxBytes) {
    throw new NoyError(`${postImage ? "帖文图片" : "图片"}超过大小限制：${filePath}（${info.size} 字节，上限 ${maxBytes} 字节${postImage && maxBytes === POST_IMAGE_LIMIT ? "，即 3 MiB" : ""}）。请压缩后重试。`);
  }
}

/** 上一次成功发评论的时间，用来避开站点的评论冷却 */
let lastCommentAt = 0;

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

// 同一进程内按操作和目标排队，覆盖读取状态、写入及回读的整个过程。
const locks = new WeakMap<object, Map<string, Promise<void>>>();
async function withLock<T>(owner: object, key: string, fn: () => Promise<T>): Promise<T> {
  let entries = locks.get(owner);
  if (!entries) { entries = new Map(); locks.set(owner, entries); }
  const previous = entries.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  entries.set(key, current);
  await previous;
  try { return await fn(); }
  finally {
    if (entries.get(key) === current) entries.delete(key);
    release();
  }
}

function verificationWarning(operation: string): string {
  return `⚠️ ${operation}已提交，但后续回读失败，结果尚未核实。请先检查站点状态，不要重复提交。`;
}

interface Uploaded {
  source: string;
  file: string;
  imageRef: string;
  bytes: number;
}

async function uploadLocalFiles(
  ctx: ToolContext,
  paths: string[],
  options: { path?: string; expectFile?: boolean; adult?: boolean } = {},
): Promise<Uploaded[]> {
  const uploaded: Uploaded[] = [];
  const postImage = !options.path || options.path === "/api/upload_image";
  const maxBytes = postImage ? Math.min(ctx.cfg.maxUploadBytes, POST_IMAGE_LIMIT) : ctx.cfg.maxUploadBytes;
  for (const raw of paths) await checkImageSize(resolve(raw), maxBytes, postImage);
  for (const raw of paths) {
    try {
    const filePath = resolve(raw);
    await checkImageSize(filePath, maxBytes, postImage);
    const mime = MIME_BY_EXT[extname(filePath).toLowerCase()];
    if (!mime) throw new NoyError(`不支持的格式：${filePath}（支持 jpg / jpeg / png / webp / gif）`);

    const data = await readFile(filePath);
    if (data.byteLength > maxBytes) throw new NoyError(`${postImage ? "帖文图片" : "图片"}超过大小限制：${filePath}（${data.byteLength} 字节，上限 ${maxBytes} 字节）。请压缩后重试。`);
    const result = await ctx.client.uploadImage({
      data,
      fileName: basename(filePath),
      mime,
      path: options.path,
      expectFile: options.expectFile,
      adult: options.adult,
    });
    uploaded.push({ source: filePath, file: result.file, imageRef: result.imageRef, bytes: data.byteLength });
    await audit(ctx.cfg, { tool: "noy_upload_image", args: { path: filePath, endpoint: options.path ?? "/api/upload_image" }, ok: true, result: { file: result.file, phase: "submitted" } });
    } catch (err) {
      if (!uploaded.length) throw err;
      throw new NoyError(`部分图片已上传：${uploaded.map((u) => u.imageRef || u.source).join("、")}；后续上传失败：${err instanceof Error ? err.message : String(err)}。请勿重复上传已完成的图片。`);
    }
  }
  return uploaded;
}

function stickerWarnings(text: string): string[] {
  const { unknown, wrongCase } = analyzeStickers(text);
  const warnings: string[] = [];
  if (wrongCase.length) {
    warnings.push(
      `⚠️ 大小写错误的表情包代码：${wrongCase.join(" ")} —— 前端正则带 i 会匹配到，但查表区分大小写，` +
        "结果是**整段代码静默消失**（不是显示成文字）。请改成小写。",
    );
  }
  if (unknown.length) {
    const hints = unknown
      .slice(0, 3)
      .map((raw) => {
        const suggestions = suggestStickers(raw.slice(1, -1).replace(/[:\-]/g, " "), 2);
        const first = suggestions[0];
        return first
          ? `${raw} → 试试 ${suggestions.map((s) => s.code).join(" 或 ")}（${first.meaning}）`
          : `${raw} → 没有相近的，建议删掉`;
      });
    warnings.push(
      `⚠️ 未收录的表情包代码：${unknown.join(" ")} —— 会原样显示成文字，不会渲染。${hints.length ? `参考：${hints.join("；")}` : ""}` +
        " 全表见 noy://stickers。",
    );
  }
  return warnings;
}

/** 发帖 / 评论后，列表有一定延迟；轮询几次尽量拿到新 ID */
async function findNewPostId(ctx: ToolContext, uid: number, title: string, sinceSec: number, adult?: boolean): Promise<number | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const list = await ctx.client.communityList({ page: 1, type: "new", adult });
    const posts: Record<string, any>[] = list.info ?? [];
    const hit = posts.find((p) => p.uid === uid && p.title === title && Number(p.time) >= sinceSec - 5);
    if (hit) return Number(hit.id);
    await sleep(700);
  }
  return null;
}

function collectRids(comments: Record<string, any>[]): Set<number> {
  const rids = new Set<number>();
  for (const comment of comments) {
    rids.add(Number(comment.rid));
    for (const reply of comment.replies ?? []) rids.add(Number(reply.rid));
  }
  return rids;
}

export function registerWriteTools(server: McpServer, ctx: ToolContext): void {
  const { client, cfg } = ctx;

  server.registerTool(
    "noy_upload_images",
    {
      title: "上传图片到图床",
      description:
        "把本地图片传到 noymanga 的图床，返回发帖可用的 `image/<file>` 引用；单张不超过 3 MiB。图片一律被服务端转成 webp。" +
        "这一步本身是写操作（占用图床空间），但不会在社区产生内容。发帖时再引用返回的 file 即可，无需重复上传。",
      inputSchema: {
        paths: z.array(z.string().min(1)).min(1).max(MAX_IMAGES).describe("本地图片绝对路径或相对当前工作目录的路径"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ paths }) =>
      run(async () => {
        const uploaded = await uploadLocalFiles(ctx, paths);
        await audit(cfg, { tool: "noy_upload_images", args: { count: paths.length }, ok: true, result: uploaded.map((u) => u.file) });
        return [
          `✅ 上传完成 ${uploaded.length} 张`,
          "",
          ...uploaded.map((u) => `- ${basename(u.source)}（${(u.bytes / 1024).toFixed(0)} KB）→ ${u.imageRef}`),
          "",
          "发帖时把上面的 imageRef 传给 noy_create_post 的 images 参数。",
          `imageRefs：${json(uploaded.map((u) => u.imageRef))}`,
        ].join("\n");
      }),
  );

  server.registerTool(
    "noy_create_post",
    {
      title: "发帖（社区）",
      description:
        "在社区发一条帖子，可选带图。发出后可用 noy_delete_post 删除自己的帖子，删除不可恢复；" +
        "⚠️ 图片是否打码由服务端判定（spoiler），客户端无法指定；发帖不返回帖子 ID，本工具会去列表里回查。" +
        "正文支持表情包代码（如 `[noygirl:yeah]`）与 `NID<书籍ID>` 引用。标题最多 36 字符、正文最多 2048 字符（空格计入，按 UTF-16 计数），单张帖文图片不超过 3 MiB。",
      inputSchema: {
        title: z.string().min(1).describe("标题，最多 36 字符，空格计入（UTF-16）"),
        content: z.string().min(1).describe("正文最多 2048 字符，空格计入（UTF-16）；支持表情包代码"),
        images: z
          .array(z.string().min(1))
          .max(MAX_IMAGES)
          .optional()
          .describe("图片：本地路径（会先自动上传）或已上传的文件名 / `image/<file>` 引用"),
        platform: z.enum(["web", "android"]).default("web").describe("客户端标识"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ title, content, images, platform, adult }) =>
      run(async () => {
        checkTextLength(title, "标题", 36);
        checkTextLength(content, "正文", 2048);
        const images_ = images ?? [];
        // 先检查全部本地图片，避免后面的文件过大时已经上传了前面的图片。
        for (const item of images_) {
          const info = await stat(resolve(item)).catch(() => null);
          if (info?.isFile()) await checkImageSize(resolve(item), Math.min(cfg.maxUploadBytes, POST_IMAGE_LIMIT), true);
        }
        const imageRefs: string[] = [];
        const uploaded: Uploaded[] = [];

        for (const item of images_) {
          // 依次判断：本地文件 → 已是发帖引用 → 已上传的文件名
          const exists = await stat(resolve(item)).then((info) => info.isFile()).catch(() => false);
          if (exists) {
            const [result] = await uploadLocalFiles(ctx, [item], { adult });
            if (result) {
              uploaded.push(result);
              imageRefs.push(result.imageRef);
            }
            continue;
          }
          if (item.startsWith("image/")) {
            imageRefs.push(item);
            continue;
          }
          if (/\.webp$/i.test(item) && !item.includes("/")) {
            imageRefs.push(`image/${item}`);
            continue;
          }
          throw new NoyError(
            `图片既不是本地文件，也不是发帖引用：${item}。` +
              "请传绝对路径，或用 noy_upload_images 先上传拿到 `image/<file>`。",
          );
        }

        const warnings = stickerWarnings(content);
        const me = (await client.userinfo(adult)).userinfo ?? {};
        const startedAt = Math.floor(Date.now() / 1000);

        const payload = await client.createPost({ title, content, imageRefs, platform, adult });
        await audit(cfg, { tool: "noy_create_post", args: { title, content, images: imageRefs, platform }, ok: true, result: { status: payload.status, phase: "submitted" } });

        let postId: number | null;
        try { postId = await findNewPostId(ctx, Number(me.Uid), title, startedAt, adult); }
        catch { return verificationWarning("发帖"); }
        await audit(cfg, {
          tool: "noy_create_post",
          args: { title, content, images: imageRefs, platform },
          ok: true,
          result: { status: payload.status, postId },
        });

        const lines = [
          `✅ 发帖成功（status=${String(payload.status)}）`,
          `标题：《${title}》 · 图片 ${imageRefs.length} 张${uploaded.length ? `（新上传 ${uploaded.length} 张）` : ""}`,
        ];
        if (postId) lines.push(`帖子 ID：${postId} → ${cfg.baseUrl}/community/${postId}`);
        else lines.push("⚠️ 列表还没刷新出来，帖子 ID 未知；稍后可用 noy_list_posts 按标题查找。");
        if (warnings.length) lines.push("", ...warnings);
        lines.push(
          "",
          "注：服务端可能把图片标记为「需模糊」（spoiler），这由服务端判定，无法手动设置。",
        );
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "noy_comment",
    {
      title: "发评论 / 回复评论",
      description:
        "在帖子下发评论。不带 reply_to_rid 是顶层评论（reply_id=-1）；带 reply_to_rid 是楼中楼回复。" +
        "正文支持表情包代码，最多 128 字符（空格计入，按 UTF-16 计数）。自己的评论可在符合归属校验时使用 noy_delete_comment 删除；接口不返回评论 ID，本工具会回读列表找出新 rid。\n" +
        "⏳ 站点对评论有**约 25 秒冷却**：连续发第二条会失败。本工具会自动等待到冷却结束再提交（最多约 25 秒），" +
        "不需要 agent 自己 sleep；但连续发多条时请预期每次调用会变慢。",
      inputSchema: {
        post_id: z.coerce.number().int().positive().describe("帖子 ID"),
        text: z.string().min(1).describe("评论最多 128 字符，空格计入（UTF-16）"),
        reply_to_rid: z.coerce
          .number()
          .int()
          .positive()
          .optional()
          .describe("要回复的评论 rid（楼中楼）；不传 = 发顶层评论"),
        platform: z.enum(["web", "android"]).default("web"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ post_id, text, reply_to_rid, platform, adult }) =>
      run(() => withLock(client, "comment", async () => {
        checkTextLength(text, "评论", 128);
        const before = await client.postDetail(post_id, adult);
        const existing = collectRids(before.data?.comments ?? []);
        const me = (await client.userinfo(adult)).userinfo ?? {};

        // 站点有约 25 秒的评论冷却：距上次成功评论不足间隔时先等一会儿，避免直接失败
        let waited = "";
        const cooldown = cfg.commentCooldownMs;
        const elapsed = Date.now() - lastCommentAt;
        if (lastCommentAt > 0 && cooldown > 0 && elapsed < cooldown) {
          const waitMs = cooldown - elapsed;
          await sleep(waitMs);
          waited = `（已自动等待 ${Math.ceil(waitMs / 1000)} 秒避开评论冷却）`;
        }

        let payload: Record<string, any>;
        try {
          payload = await client.reply({ postId: post_id, text, replyToRid: reply_to_rid, platform, adult });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes("status=error")) {
            throw new NoyError(
              `${message}。如果刚才发过评论，站点有约 ${Math.round(cooldown / 1000)} 秒冷却，等一会儿再试；` +
                "空白内容、重复内容或敏感词也会返回同样的 error。",
            );
          }
          throw err;
        }
        lastCommentAt = Date.now();
        await audit(cfg, { tool: "noy_comment", args: { post_id, text, reply_to_rid }, ok: true, result: { status: payload.status, phase: "submitted" } });

        // 回读找新 rid（接口不返回）
        let found: Record<string, any> | null = null;
        for (let attempt = 0; attempt < 4 && !found; attempt += 1) {
          await sleep(attempt === 0 ? 300 : 700);
          let after: Record<string, any>;
          try { after = await client.postDetail(post_id, adult); }
          catch { return verificationWarning("评论"); }
          const pool: Record<string, any>[] = [];
          for (const comment of after.data?.comments ?? []) {
            pool.push(comment, ...(comment.replies ?? []));
          }
          found =
            pool.find(
              (c) => !existing.has(Number(c.rid)) && Number(c.uid) === Number(me.Uid) && String(c.content) === text,
            ) ?? null;
        }

        await audit(cfg, {
          tool: "noy_comment",
          args: { post_id, text, reply_to_rid },
          ok: true,
          result: { status: payload.status, rid: found?.rid ?? null },
        });

        const warnings = stickerWarnings(text);
        const lines = [
          `✅ 已发布（status=${String(payload.status)}）· 帖子 #${post_id} · ${reply_to_rid ? `回复 rid ${reply_to_rid}` : "顶层评论"}${waited}`,
        ];
        if (found) {
          lines.push(`新评论 rid ${found.rid}${found.root_id ? ` · root_id ${found.root_id}` : ""}`);
        } else {
          lines.push("⚠️ 回读没找到新评论（可能列表延迟），稍后再用 noy_read_post 确认。");
        }
        if (warnings.length) lines.push("", ...warnings);
        return lines.join("\n");
      })),
  );

  server.registerTool(
    "noy_edit_post",
    {
      title: "编辑帖子",
      description:
        "修改自己帖子的标题和/或正文（只传要改的字段，未传的沿用当前值）。只能改文字，**改不了图片和 spoiler**；" +
        "编辑不会把帖子顶到前面。⚠️ 会覆盖原内容，请先 noy_read_post 确认。",
      inputSchema: {
        post_id: z.coerce.number().int().positive(),
        title: z.string().min(1).optional().describe("标题最多 36 字符，空格计入（UTF-16）"),
        content: z.string().min(1).optional().describe("正文最多 2048 字符，空格计入（UTF-16）"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ post_id, title, content, adult }) =>
      run(async () => {
        if (title === undefined && content === undefined) {
          throw new NoyError("至少提供 title 或 content 之一");
        }
        if (title !== undefined) checkTextLength(title, "标题", 36);
        if (content !== undefined) checkTextLength(content, "正文", 2048);
        const before = (await client.postDetail(post_id, adult)).data?.post ?? {};
        const nextTitle = title ?? String(before.title ?? "");
        const nextContent = content ?? String(before.content ?? "");
        checkTextLength(nextTitle, "标题", 36);
        checkTextLength(nextContent, "正文", 2048);
        const warnings = content ? stickerWarnings(content) : [];

        const payload = await client.editPost({ postId: post_id, title: nextTitle, content: nextContent, adult });
        await audit(cfg, { tool: "noy_edit_post", args: { post_id, title: nextTitle, content: nextContent }, ok: true, result: { status: payload.status, phase: "submitted" } });
        let after: Record<string, any>;
        try { after = (await client.postDetail(post_id, adult)).data?.post ?? {}; }
        catch { return verificationWarning("编辑"); }
        await audit(cfg, {
          tool: "noy_edit_post",
          args: { post_id, title: nextTitle, content: nextContent },
          ok: true,
          result: { status: payload.status, edit: after.edit },
        });

        const changed = (a: unknown, b: unknown) => (String(a) === String(b) ? "未变" : "已更新");
        return [
          `✅ 已提交（status=${String(payload.status)}）`,
          `标题：${changed(before.title, after.title)}`,
          `正文：${changed(before.content, after.content)}`,
          `封面图 / 图片：${(after.image ?? []).length} 张（不可修改）`,
          `最后编辑时间：${fmtTime(after.edit)}`,
          "",
          "当前正文：",
          String(after.content ?? ""),
          ...(warnings.length ? ["", ...warnings] : []),
        ].join("\n");
      }),
  );

  server.registerTool(
    "noy_like_post",
    {
      title: "点赞 / 取消点赞",
      description:
        "给帖子点赞或取消点赞。接口是**开关式**（调一次翻转一次），所以本工具会先读当前状态再决定要不要调，" +
        "并在调用后回读确认。可以指定 action=like / unlike 表达明确意图，避免重复调用把自己又取消掉。",
      inputSchema: {
        post_id: z.coerce.number().int().positive(),
        action: z.enum(["like", "unlike", "toggle"]).default("like").describe("like = 点赞；unlike = 取消；toggle = 翻转"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ post_id, action, adult }) =>
      run(() => withLock(client, `like:${post_id}`, async () => {
        const before = (await client.postDetail(post_id, adult)).data?.post ?? {};
        const wasLiked = Boolean(before.is_like);
        const wantLiked = action === "toggle" ? !wasLiked : action === "like";

        if (wasLiked === wantLiked) {
          return `ℹ️ 已经是「${wantLiked ? "已赞" : "未赞"}」状态，没有调用接口（点赞数 ${before.like}）。`;
        }

        const payload = await client.like(post_id, adult);
        await audit(cfg, { tool: "noy_like_post", args: { post_id, action }, ok: true, result: { status: payload.status, phase: "submitted" } });
        let after: Record<string, any>;
        try { after = (await client.postDetail(post_id, adult)).data?.post ?? {}; }
        catch { return verificationWarning("点赞操作"); }
        await audit(cfg, {
          tool: "noy_like_post",
          args: { post_id, action },
          ok: true,
          result: { status: payload.status, like: after.like, is_like: after.is_like },
        });

        if (Boolean(after.is_like) === wasLiked) {
          return `⚠️ 已提交点赞操作，但回读时状态未变化（status=${String(payload.status)}）。请先检查帖子，避免重复切换。`;
        }
        return [
          `✅ ${wantLiked ? "已点赞" : "已取消点赞"} #${post_id}`,
          `点赞数：${before.like} → ${after.like} · is_like：${wasLiked} → ${after.is_like}`,
        ].join("\n");
      })),
  );

  server.registerTool(
    "noy_checkin",
    {
      title: "每日签到",
      description:
        "执行每日签到（+1 积分，连续天数 +1）。会先查记录：今天已签则直接返回、不重复调用。" +
        "站点按 UTC+8 的 00:00 重置；签到时间不记录具体时刻，统一写当天 0 点。",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () =>
      run(() => withLock(client, "checkin", async () => {
        const before = await client.signinRecord();
        if (before.today) {
          return `ℹ️ 今天已经签过了（连续 ${before.continuous} 天），没有调用签到接口。`;
        }
        const integralBefore = Number((await client.userinfo()).userinfo?.Integral ?? 0);
        const payload = await client.signinSign();
        await audit(cfg, { tool: "noy_checkin", args: {}, ok: payload.status === 200, result: { status: payload.status, phase: "submitted" } });
        if (payload.status !== 200) throw new NoyError(`签到失败：status=${String(payload.status)} / msg=${String(payload.msg ?? "?")}`);
        let after: Record<string, any>;
        let integralAfter: number;
        try {
          after = await client.signinRecord();
          integralAfter = Number((await client.userinfo()).userinfo?.Integral ?? 0);
        } catch { return verificationWarning("签到"); }
        await audit(cfg, {
          tool: "noy_checkin",
          args: {},
          ok: payload.status === 200,
          result: { status: payload.status, msg: payload.msg, continuous: payload.continuous },
        });

        if (payload.status !== 200) {
          throw new NoyError(
            `签到失败：status=${String(payload.status)} / msg=${String(payload.msg ?? "?")}。` +
              "注意这个接口的 status 是**数字**（200/500），500 通常是「今天已经签过」。",
          );
        }
        const delta = integralAfter - integralBefore;
        return [
          "✅ 签到成功",
          `连续天数：${payload.continuous ?? after.continuous} 天`,
          `积分：${integralBefore} → ${integralAfter}（${delta >= 0 ? "+" : ""}${delta}）`,
          `今天状态：today=${after.today}`,
        ].join("\n");
      })),
  );

  server.registerTool(
    "noy_set_badge",
    {
      title: "佩戴 / 取消佩戴徽章",
      description:
        "设置徽章佩戴状态。接口本身是**开关式**且**不校验 ID**（传垃圾值会写进 show 数组），" +
        "所以本工具会先校验 ID 是否在徽章表里，再按当前状态决定是否需要切换，保证幂等。",
      inputSchema: {
        badge_id: z.coerce.number().int().describe("徽章 ID，来自 noy_list_badges"),
        wear: z.boolean().default(true).describe("true = 佩戴，false = 取消佩戴"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ badge_id, wear }) =>
      run(() => withLock(client, `badge:${badge_id}`, async () => {
        const payload = await client.badges();
        const all: Record<string, any>[] = payload.data ?? [];
        const badge = all.find((b) => Number(b.Id) === badge_id);
        if (!badge) {
          throw new NoyError(
            `徽章 ${badge_id} 不存在。可用 ID：${all.map((b) => b.Id).join(", ")}（见 noy_list_badges）`,
          );
        }
        const wearing = new Set<string>((payload.show ?? []).map(String));
        const isWearing = wearing.has(String(badge_id));

        if (isWearing === wear) {
          return `ℹ️ 「${badge.Name}」已经${wear ? "佩戴中" : "未佩戴"}，没有调用接口。`;
        }

        const result = await client.setBadgeShow(badge_id);
        await audit(cfg, { tool: "noy_set_badge", args: { badge_id, wear }, ok: true, result: { status: result.status, phase: "submitted" } });
        let after: Record<string, any>;
        try { after = await client.badges(); }
        catch { return verificationWarning("徽章操作"); }
        const nowWearing = new Set<string>((after.show ?? []).map(String));
        await audit(cfg, {
          tool: "noy_set_badge",
          args: { badge_id, wear },
          ok: true,
          result: { status: result.status, show: after.show },
        });

        return [
          `✅ ${wear ? "已佩戴" : "已取消"}「${badge.Name}」（#${badge_id}）`,
          `佩戴列表：${(after.show ?? []).join(", ") || "（空）"}`,
          `校验：${nowWearing.has(String(badge_id)) === wear ? "状态已生效" : "⚠️ 状态与预期不符，请回读 noy_list_badges"}`,
          "",
          "提示：`show` 的顺序就是佩戴顺序；脏值（不存在的 ID）会一直留在里面，只能再切一次清掉。",
        ].join("\n");
      })),
  );

  server.registerTool(
    "noy_delete_post",
    {
      title: "删除帖子（自己的）",
      description:
        "删除**自己发的**帖子：POST /api/v3/remove_content(id, item=community)。\n" +
        "⚠️ 删除后帖子详情返回 `status: not_found`、从列表消失，**不可恢复**（90 天过期机制之外的即时删除）。\n" +
        "⚠️ 服务端不校验：不存在的 id / 重复删除都返回 ok，删除结果以回读详情为准。\n" +
        "⚠️ web 端没有删帖按钮（只有评论删除），此接口来自实测；对**他人**帖子的权限边界未测。\n" +
        "先确认这是你自己的帖子，必要时先 noy_read_post 看一眼内容。",
      inputSchema: {
        post_id: z.coerce.number().int().positive().describe("要删除的帖子 ID"),
        confirm: z
          .boolean()
          .default(false)
          .describe("安全开关：必须显式传 true 才会执行删除"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ post_id, confirm }) =>
      run(async () => {
        if (!confirm) {
          return [
            `⛔ 未执行。删除 #${post_id} 是不可恢复操作，确认后请传 confirm=true。`,
            "建议先 noy_read_post 确认内容，再带 confirm=true 调用。",
          ].join("\n");
        }
        const before = await client.postDetail(post_id);
        const existed = before.status === "ok" && before.data?.post?.id;
        const uid = Number((await client.userinfo()).userinfo?.Uid);
        if (!Number.isSafeInteger(uid) || uid <= 0 || Number(before.data?.post?.uid) !== uid) {
          throw new NoyError("无法确认帖子属于当前账号，未执行删除。");
        }
        const payload = await client.removeContent({ id: post_id, item: "community" });
        await audit(cfg, { tool: "noy_delete_post", args: { post_id, confirm }, ok: true, result: { status: payload.status, phase: "submitted" } });
        const after = await client.postDetail(post_id).catch((err) => ({
          status: err instanceof NoyApiError ? err.status : `err:${String(err).slice(0, 40)}`,
        }));
        const gone = after.status === "not_found";
        await audit(cfg, {
          tool: "noy_delete_post",
          args: { post_id, confirm },
          ok: gone,
          result: { status: payload.status, existed: Boolean(existed), after: after.status },
        });
        if (!existed && !gone) {
          return `⚠️ 接口返回 ok，但删除前帖子就不存在（服务端不校验 id）。无需进一步操作。`;
        }
        return [
          gone ? `✅ 帖子 #${post_id} 已删除（详情现在返回 not_found）` : `⚠️ 已调用删除接口，但详情状态是 ${String(after.status)}，请确认`,
          gone ? "此操作不可恢复；帖子详情已不可访问。" : "删除结果尚未确认，请检查帖子状态。",
        ].join("\n");
      }),
  );

  server.registerTool(
    "noy_delete_comment",
    {
      title: "删除评论（自己的）",
      description:
        "删除**自己发的**帖子评论（顶层或楼中楼同参数）：POST /api/v3/remove_content(id, item=community_reply)。\n" +
        "web 端自己的评论旁有「刪除」按钮（带确认框），这个接口就是它背后的调用。\n" +
        "⚠️ 服务端不校验 id / 重复删除，一律返回 ok；结果以回读详情为准。",
      inputSchema: {
        post_id: z.coerce.number().int().positive().describe("评论所在的帖子 ID"),
        rid: z.coerce.number().int().positive().describe("要删除的评论 rid"),
        confirm: z.boolean().default(false).describe("安全开关：必须显式传 true 才会执行"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ post_id, rid, confirm, adult }) =>
      run(async () => {
        if (!confirm) {
          return [
            `⛔ 未执行。删除评论 rid ${rid} 是不可恢复操作，确认后请传 confirm=true。`,
          ].join("\n");
        }
        const before = await client.postDetail(post_id, adult);
        const pool: Record<string, any>[] = [];
        for (const comment of before.data?.comments ?? []) pool.push(comment, ...(comment.replies ?? []));
        const target = pool.find((c) => Number(c.rid) === rid);
        if (!target) throw new NoyError(`当前帖子可见评论中未找到 rid ${rid}，无法确认归属，未执行删除。`);
        const uid = Number((await client.userinfo(adult)).userinfo?.Uid);
        if (!Number.isSafeInteger(uid) || uid <= 0 || Number(target.uid) !== uid) {
          throw new NoyError("无法确认评论属于当前账号，未执行删除。");
        }

        const payload = await client.removeContent({ id: rid, item: "community_reply", adult });
        await audit(cfg, { tool: "noy_delete_comment", args: { post_id, rid, confirm }, ok: true, result: { status: payload.status, phase: "submitted" } });
        let after: Record<string, any>;
        try { after = await client.postDetail(post_id, adult); }
        catch { return verificationWarning("删除评论"); }
        const poolAfter: Record<string, any>[] = [];
        for (const comment of after.data?.comments ?? []) poolAfter.push(comment, ...(comment.replies ?? []));
        const stillThere = poolAfter.some((c) => Number(c.rid) === rid);
        await audit(cfg, {
          tool: "noy_delete_comment",
          args: { post_id, rid, confirm },
          ok: !stillThere,
          result: { status: payload.status, existed: Boolean(target), stillThere },
        });
        return [
          !target && !stillThere
            ? `⚠️ 删除前就没找到 rid ${rid}（服务端不校验 id，接口照常返回 ok）。`
            : stillThere
              ? `⚠️ 接口返回 ok，但回读时评论仍在，请人工确认。`
              : `✅ 评论 rid ${rid} 已提交删除，当前回读页面中未看到；分页或预览变化时请进一步确认。`,
          "此操作不可恢复。",
        ].join("\n");
      }),
  );

  server.registerTool(
    "noy_set_profile_image",
    {
      title: "设置头像 / 主页背景图",
      description:
        "上传本地图片并设为头像或主页背景图（服务端会把新文件直接写进资料，没有单独的「保存」接口）。\n" +
        "⚠️ 会**覆盖**当前头像/背景图，旧文件不会自动删除；工具会返回旧地址，方便你回滚。\n" +
        "头像与背景图走不同的图床端点（upload_avatar / upload_bg），限制比发帖图片更严（过大会报 size）。",
      inputSchema: {
        kind: z.enum(["avatar", "bg"]).describe("avatar = 头像，bg = 主页背景图"),
        path: z.string().min(1).describe("本地图片路径（jpg / png / webp / gif）"),
        adult: adultParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ kind, path, adult }) =>
      run(async () => {
        const before = (await client.userinfo(adult)).userinfo ?? {};
        const field = kind === "avatar" ? "Avatar" : "Bg";
        const oldRelative = String(before[field] ?? "");
        const oldUrl = client.bucketImageUrl(oldRelative);

        const [uploaded] = await uploadLocalFiles(ctx, [path], { path: `/api/upload_${kind}`, expectFile: false, adult });
        if (!uploaded) throw new NoyError("上传失败：没有拿到结果");

        // 回读确认：服务端是否真的把新文件写进了资料
        let after: Record<string, any>;
        try { after = (await client.userinfo(adult)).userinfo ?? {}; }
        catch { return verificationWarning(kind === "avatar" ? "头像更新" : "背景图更新"); }
        const newRelative = String(after[field] ?? "");
        const newUrl = client.bucketImageUrl(newRelative);
        const changed = newRelative !== "" && newRelative !== oldRelative;

        await audit(cfg, {
          tool: "noy_set_profile_image",
          args: { kind, path: uploaded.source },
          ok: changed,
          result: { before: oldRelative, after: newRelative },
        });

        if (!changed) {
          throw new NoyError(
            `图片已上传，但资料里的 ${field} 没变（仍是 ${oldRelative || "空"}）。` +
              "可能这个端点只负责上传、不负责应用；先别重复尝试，把这条报错反馈给维护者。",
          );
        }

        return [
          `✅ 已更新${kind === "avatar" ? "头像" : "背景图"}`,
          `旧：${oldUrl ?? "—"}`,
          `新：${newUrl ?? "—"}`,
          "",
          "提示：旧文件仍留在图床上（不会自动删除）；想回滚就把旧图下载下来再设一次。",
        ].join("\n");
      }),
  );

  // ------------------------------------------------------------------ 收藏 / 分类

  server.registerTool(
    "noy_favorite_book",
    {
      title: "收藏 / 取消收藏书籍",
      description:
        "把一本书加入或移出收藏。action=add 默认加入（class_id 默认 default 未分类，也可以是自定义分类 id）；" +
        "action=remove 删除收藏；action=toggle 会先读 Book.F 当前状态再切换。写后会回读 Book.F 确认并记审计日志。",
      inputSchema: {
        bid: z.coerce.number().int().positive().describe("书籍 ID（Bid）"),
        action: z.enum(["add", "remove", "toggle"]).default("add"),
        class_id: z.string().optional().describe("action=add 时的目标分类：自定义分类 id 或 default（默认）"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ bid, action, class_id }) =>
      run(async () =>
        withLock(client, `favorite:${bid}`, async () => {
          const isFav = async (): Promise<boolean> => {
            const payload = await client.bookDetail(bid);
            return Boolean(payload.book?.info?.F);
          };
          const before = await isFav();
          let target: boolean;
          let note = "";
          if (action === "add") {
            target = true;
            if (before) note = "已在收藏中（未移动分类；要换分类请用 noy_move_favorites）";
            else {
              const payload = await client.addFavorite(bid, class_id ?? "default");
              if (payload.added === false) note = "接口返回 added=false（已收藏）";
            }
          } else if (action === "remove") {
            target = false;
            if (!before) note = "本来就不在收藏中";
            else await client.deleteFavorite(bid);
          } else {
            target = !before;
            if (target) {
              const payload = await client.addFavorite(bid, class_id ?? "default");
              if (payload.added === false) note = "接口返回 added=false";
            } else {
              await client.deleteFavorite(bid);
            }
          }
          let after: boolean | null;
          try { after = await isFav(); } catch { after = null; }
          await audit(cfg, { tool: "noy_favorite_book", args: { bid, action, class_id }, ok: true, result: { before, target, after } });
          if (after === null) return `⚠️ 收藏操作已提交（Bid ${bid} → ${target ? "收藏" : "取消收藏"}），但回读失败，结果未核实。请先检查站点，不要重复提交。`;
          if (after !== target) return `⚠️ 收藏操作已提交，但回读状态不符（期望 ${target ? "已收藏" : "未收藏"}，实际 ${after ? "已收藏" : "未收藏"}）。请先检查站点，不要重复提交。`;
          return `${target ? "⭐ 已收藏" : "已取消收藏"} Bid ${bid}（Book.F=${after}）${note ? ` · ${note}` : ""}`;
        }),
      ),
  );

  server.registerTool(
    "noy_move_favorites",
    {
      title: "移动收藏分类（支持批量）",
      description: "把 1~20 本收藏移动到指定分类（自定义分类 id 或 default 未分类）。底层走 /api/v4/favorites/change/batch（book_ids 重复表单字段）。",
      inputSchema: {
        book_ids: z.array(z.coerce.number().int().positive()).min(1).max(20).describe("要移动的书籍 Bid 列表（1~20 个）"),
        class: z.string().min(1).describe('目标分类：自定义分类 id 或 "default"（未分类）'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ book_ids, class: cls }) =>
      run(async () => {
        const key = [...book_ids].sort((a, b) => a - b).join(",");
        return withLock(client, `favorite-batch:${key}`, async () => {
          const payload = await client.changeFavoriteClassBatch(book_ids, cls);
          await audit(cfg, { tool: "noy_move_favorites", args: { book_ids, class: cls }, ok: true, result: { status: payload.status } });
          return `✅ 已把 ${book_ids.length} 本收藏移动到「${cls === "default" ? "未分类" : cls}」（status=${payload.status}）。可用 noy_list_favorites(class="${cls}") 查看结果。`;
        });
      }),
  );

  server.registerTool(
    "noy_remove_favorites",
    {
      title: "批量删除收藏",
      description: "批量删除 1~20 本收藏（/api/v4/favorites/delete/batch）。必须显式传 confirm=true；删除后会逐本回读 Book.F 确认。",
      inputSchema: {
        book_ids: z.array(z.coerce.number().int().positive()).min(1).max(20).describe("要删除的书籍 Bid 列表（1~20 个）"),
        confirm: z.boolean().default(false).describe("安全开关：必须显式传 true 才会执行"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ book_ids, confirm }) =>
      run(async () => {
        if (!confirm) {
          return `⛔ 未执行。批量删除 ${book_ids.length} 本收藏是不可恢复操作，确认后请传 confirm=true。`;
        }
        const key = [...book_ids].sort((a, b) => a - b).join(",");
        return withLock(client, `favorite-batch:${key}`, async () => {
          const payload = await client.deleteFavoriteBatch(book_ids, "book");
          const stillFav: number[] = [];
          for (const bid of book_ids) {
            try {
              const detail = await client.bookDetail(bid);
              if (detail.book?.info?.F) stillFav.push(bid);
            } catch {
              stillFav.push(bid);
            }
          }
          await audit(cfg, { tool: "noy_remove_favorites", args: { book_ids, confirm }, ok: true, result: { status: payload.status, stillFav } });
          if (stillFav.length) return `⚠️ 批量删除已提交，但回读仍显示收藏中：${stillFav.join(", ")}。请先检查站点，不要重复提交。`;
          return `✅ 已删除 ${book_ids.length} 本收藏并回读确认（Book.F=false）。`;
        });
      }),
  );

  server.registerTool(
    "noy_manage_favorite_class",
    {
      title: "管理收藏分类",
      description: "新增 / 编辑 / 删除自定义收藏分类。action=add 需要 name；edit 需要 class_id + name；delete 需要 class_id 且必须 confirm=true。",
      inputSchema: {
        action: z.enum(["add", "edit", "delete"]),
        class_id: z.string().optional().describe("分类 id（edit / delete 必填）"),
        name: z.string().optional().describe("分类名（add / edit 必填）"),
        confirm: z.boolean().default(false).describe("action=delete 时的安全开关"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ action, class_id, name, confirm }) =>
      run(async () => {
        if (action === "add") {
          if (!name || !name.trim()) throw new NoyError("新增分类需要非空的 name");
          const payload = await client.addFavoriteClass(name.trim());
          await audit(cfg, { tool: "noy_manage_favorite_class", args: { action, name }, ok: true, result: { status: payload.status } });
          return `✅ 已新增收藏分类「${name.trim()}」（status=${payload.status}）。接口不返回 id，请调 noy_list_favorite_classes 查看。`;
        }
        if (!class_id) throw new NoyError(`${action} 分类需要 class_id`);
        if (action === "edit") {
          if (!name || !name.trim()) throw new NoyError("编辑分类需要非空的 name");
          const payload = await client.editFavoriteClass(class_id, name.trim());
          await audit(cfg, { tool: "noy_manage_favorite_class", args: { action, class_id, name }, ok: true, result: { status: payload.status } });
          return `✅ 已更新收藏分类 ${class_id} →「${name.trim()}」（status=${payload.status}）。`;
        }
        if (!confirm) return `⛔ 未执行。删除收藏分类 ${class_id} 需要 confirm=true（分类里的收藏是否会保留/回到未分类未确认，请先确认）。`;
        const payload = await client.deleteFavoriteClass(class_id);
        await audit(cfg, { tool: "noy_manage_favorite_class", args: { action, class_id, confirm }, ok: true, result: { status: payload.status } });
        return `✅ 已删除收藏分类 ${class_id}（status=${payload.status}）。`;
      }),
  );

  server.registerTool(
    "noy_toggle_stream_favorite",
    {
      title: "收藏 / 取消收藏動畫",
      description: "切换一部動畫的收藏状态（/api/v3/stream_toggle_fav，toggle）。会先读 f 状态、写后回读并记审计。需要流媒体观看权限。",
      inputSchema: {
        sid: z.coerce.number().int().positive().describe("動畫 ID（sid）"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ sid }) =>
      run(async () =>
        withLock(client, `stream-fav:${sid}`, async () => {
          const beforePayload = await client.streamInfo(sid);
          const before = Boolean(beforePayload.data?.f);
          const payload = await client.toggleStreamFavorite(sid);
          let after: boolean | null;
          try {
            const afterPayload = await client.streamInfo(sid);
            after = Boolean(afterPayload.data?.f);
          } catch {
            after = null;
          }
          const expected = !before;
          await audit(cfg, { tool: "noy_toggle_stream_favorite", args: { sid }, ok: true, result: { before, expected, after, status: payload.status } });
          if (after === null) return `⚠️ 動畫收藏切换已提交（sid ${sid}），但回读失败，结果未核实。请先检查站点，不要重复提交。`;
          if (after !== expected) return `⚠️ 動畫收藏切换已提交，但回读不符（期望 ${expected ? "已收藏" : "未收藏"}，实际 ${after ? "已收藏" : "未收藏"}）。请先检查站点，不要重复提交。`;
          return `${expected ? "⭐ 已收藏" : "已取消收藏"} 動畫 sid ${sid}（f=${after}）。`;
        }),
      ),
  );

  // ------------------------------------------------------------------ 阅读 / 历史

  server.registerTool(
    "noy_sync_reading",
    {
      title: "上传阅读进度",
      description: "把某本书的阅读进度同步到云端（POST /api/v4/sync/reading，bid + chapter_id）。chapter_id 来自 noy_book_detail 的章节 ID。会写入云端进度并记审计。",
      inputSchema: {
        bid: z.coerce.number().int().positive().describe("书籍 ID（Bid）"),
        chapter_id: z.coerce.number().int().positive().describe("章节 ID"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ bid, chapter_id }) =>
      run(async () => {
        const payload = await client.syncReading(bid, chapter_id);
        await audit(cfg, { tool: "noy_sync_reading", args: { bid, chapter_id }, ok: true, result: { status: payload.status, accepted: payload.accepted, has_data: payload.has_data } });
        if (payload.has_data && payload.data) {
          return `✅ 已同步阅读进度：Bid ${bid} → chapter_id ${payload.data.chapter_id ?? chapter_id}（更新于 ${fmtTime(payload.data.updated_at)}）`;
        }
        return `📖 阅读进度已提交：Bid ${bid} chapter_id=${chapter_id} · status=${payload.status} · accepted=${payload.accepted ?? "?"} · has_data=${payload.has_data ?? "?"}${payload.msg ? ` · ${payload.msg}` : ""}`;
      }),
  );

  server.registerTool(
    "noy_clear_history",
    {
      title: "清空浏览历史",
      description: "清空账号下全部云端浏览历史（POST /api/v3/history/clear），不可恢复。必须显式传 confirm=true；清空后会回读确认。",
      inputSchema: {
        confirm: z.boolean().default(false).describe("安全开关：必须显式传 true 才会清空"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ confirm }) =>
      run(async () => {
        if (!confirm) return "⛔ 未执行。清空全部浏览历史不可恢复，确认后请传 confirm=true。";
        const payload = await client.clearHistory();
        let confirmed = false;
        try {
          const after = await client.history(0);
          confirmed = Array.isArray(after.data) && after.data.length === 0;
        } catch {
          confirmed = false;
        }
        await audit(cfg, { tool: "noy_clear_history", args: { confirm }, ok: true, result: { status: payload.status, confirmed } });
        return confirmed
          ? "✅ 已清空浏览历史（回读 history 为空）。"
          : `⚠️ 清空请求已提交（status=${payload.status}），但回读历史失败，请自行确认。`;
      }),
  );

  // ------------------------------------------------------------------ 积分商店 / 推送

  server.registerTool(
    "noy_buy_store_item",
    {
      title: "购买积分商店物品",
      description:
        "用积分购买商店物品（POST /api/v3/buy_store，id 来自 noy_list_store_items）。**会真实扣积分**；" +
        "必须显式传 confirm=true。未确认时会先显示商品名和价格（price 单位 1/100 积分，展示换算后的积分）。",
      inputSchema: {
        id: z.coerce.number().int().positive().describe("商品 id（来自 noy_list_store_items）"),
        confirm: z.boolean().default(false).describe("安全开关：必须显式传 true 才会购买（会扣积分）"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ id, confirm }) =>
      run(async () =>
        withLock(client, `store:${id}`, async () => {
          const findItem = async (): Promise<{ item: Record<string, any>; time: Record<string, any> } | null> => {
            for (let page = 1; page <= 5; page += 1) {
              const list = await client.storeList(page);
              const items: Record<string, any>[] = list.data ?? [];
              const hit = items.find((item) => Number(item.id) === id);
              if (hit) return { item: hit, time: list.time ?? {} };
              if (items.length < 40) break;
            }
            return null;
          };
          const found = await findItem();
          const itemName = found ? String(found.item.name ?? `#${id}`) : `#${id}`;
          const price = found ? Number(found.item.price ?? 0) : 0;
          if (!confirm) {
            if (!found) return `⛔ 未执行：积分商店里没有找到商品 #${id}。`;
            return `⛔ 未购买。商品 #${id}「${itemName}」价格 ${(price / 100).toFixed(2)} 积分；确认购买请传 confirm=true（会真实扣积分）。`;
          }
          let payload: Record<string, any>;
          try {
            payload = await client.buyStore(id);
          } catch (err) {
            if (err instanceof NoyApiError) {
              if (err.status === "amount") return `❌ 积分不足，未购买 #${id}（status=amount）。`;
              if (err.status === "not_found") return `❌ 商品 #${id} 不存在（status=not_found）。`;
            }
            throw err;
          }
          await audit(cfg, { tool: "noy_buy_store_item", args: { id, confirm }, ok: true, result: { status: payload.status, name: itemName, price } });
          let balance = "";
          try {
            const info = await client.userinfo();
            if (info.userinfo?.Integral !== undefined) balance = ` · 当前积分 ${info.userinfo.Integral}`;
          } catch {
            balance = "";
          }
          return `✅ 已购买商品 #${id}「${itemName}」，花费约 ${(price / 100).toFixed(2)} 积分${balance}。可用 noy_list_store_items 查看拥有状态。`;
        }),
      ),
  );

  server.registerTool(
    "noy_mark_push_read",
    {
      title: "标记推送已读",
      description: "把某部作品的更新推送标记为已读（POST /api/v4/push/set/read，comic_id）。会记审计日志。",
      inputSchema: {
        comic_id: z.coerce.number().int().positive().describe("作品 ID（书籍 Bid）"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ comic_id }) =>
      run(async () => {
        const payload = await client.setPushRead(comic_id);
        await audit(cfg, { tool: "noy_mark_push_read", args: { comic_id }, ok: true, result: { status: payload.status } });
        return `✅ 已把 Bid ${comic_id} 的更新推送标记为已读（status=${payload.status}）。`;
      }),
  );

  // 账号密码登录默认关闭：密码会进入对话记录 / 宿主日志，风险比复制 cookie 高
  if (cfg.allowPasswordLogin) {
    server.registerTool(
      "noy_login",
      {
        title: "账号密码登录（可选，默认关闭）",
        description:
          "用邮箱 + 密码换一个新的 NOY_SESSION，并在**当前进程内**生效（重启 MCP 后失效）。" +
          "⚠️ 密码会出现在对话记录和宿主日志里，除非你明确需要，否则更推荐直接把 cookie 配到环境变量 NOY_SESSION。" +
          "⚠️ 这不会吊销其它会话，但会导致本进程使用新 cookie。需要 NOY_ALLOW_PASSWORD_LOGIN=true 才会注册本工具。",
        inputSchema: {
          email: z.string().email(),
          password: z.string().min(1),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async ({ email, password }) =>
        run(async () => {
          const cookie = await client.login(email, password);
          client.cfg.session = cookie;
          // 仅内存登录（不落盘）：热刷新不能用旧的会话文件覆盖它
          client.cfg.sessionSource = "login";
          client.cfg.sessionMeta = undefined;
          await audit(cfg, { tool: "noy_login", args: { email }, ok: true, result: { phase: "submitted" } });
          let info: Record<string, any>;
          try { info = (await client.userinfo()).userinfo ?? {}; }
          catch { return verificationWarning("登录"); }
          await audit(cfg, { tool: "noy_login", args: { email }, ok: true, result: { uid: info.Uid } });
          return [
            `✅ 已登录：${info.Username}（UID ${info.Uid}）`,
            `cookie 已在当前进程内生效（${cookie.slice(0, 8)}…，共 ${cookie.length} 字符）`,
            "",
            "要长期生效：把这段 cookie 写进 MCP 配置的 NOY_SESSION 并重启客户端（值可用浏览器 DevTools 复制）。",
          ].join("\n");
        }),
    );
  }
}

/** 仅供测试：暴露给单测复用的纯函数 */
export { stickerWarnings, uploadLocalFiles, collectRids, MAX_IMAGES, pageParam as _pageParam };
