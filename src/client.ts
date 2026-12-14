import { NoyApiError, NoyAuthError, NoyError } from "./errors.js";
import type { Config } from "./config.js";
import { refreshStoredSession } from "./session.js";
import { VERSION } from "./version.js";

export type FormValue = string | number | boolean | null | undefined | Array<string | number>;
export type FormBody = Record<string, FormValue>;
export type Json = Record<string, any>;

export interface RequestOptions {
  /** allow-adult 请求头；不传则用配置里的默认值 */
  adult?: boolean;
  timeoutMs?: number;
  /** 只读请求的重试次数；0 表示禁止重试 */
  retry?: number;
  /** 下载响应的最大字节数 */
  maxResponseBytes?: number;
}

export interface UploadInput {
  data: Uint8Array;
  fileName: string;
  mime: string;
  /** 图床路径，默认发帖用的 /api/upload_image */
  path?: string;
  adult?: boolean;
  /** 是否要求响应里带 `file`。发帖图片需要；头像 / 背景图只返回 `status: ok`（默认 true） */
  expectFile?: boolean;
}

export type ProfileImageKind = "avatar" | "bg";

export interface UploadResult {
  file: string;
  /** 发帖时用的引用：`image/<file>` */
  imageRef: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function describe(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    return cause ? `${err.message}（${String(cause)}）` : err.message;
  }
  return String(err);
}

/**
 * 站点 HTTP 客户端。
 *
 * 设计要点：
 * - 业务状态藏在响应体的 `status` 里，HTTP 码几乎恒为 200，所以 `status === 'login'` 才抛鉴权错误；
 * - 签到接口的 `status` 是**数字**（200/500），不能按字符串判断；
 * - 写操作仅在确定连接尚未建立时重试，避免重复提交；
 * - 上传走独立域名，**不带 Cookie**，只带一次性 token。
 */
export class NoyClient {
  constructor(readonly cfg: Config) {}

  get authenticated(): boolean {
    return this.cfg.session !== null;
  }

  private adult(adult?: boolean): boolean {
    return adult ?? this.cfg.defaultAdult;
  }

  private headers(adult: boolean, withCookie: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "allow-adult": adult ? "true" : "false",
      origin: this.cfg.baseUrl,
      referer: `${this.cfg.baseUrl}/`,
      "user-agent": `noyacg-mcp/${VERSION}`,
    };
    if (withCookie && this.cfg.session) headers.cookie = `NOY_SESSION=${this.cfg.session}`;
    return headers;
  }

  private async request(url: string, init: RequestInit, opts: RequestOptions): Promise<Response> {
    const retries = opts.retry ?? 2;
    const safe = (opts.retry ?? 0) > 0 || init.method === "GET";
    const timeout = opts.timeoutMs ?? this.cfg.timeoutMs;
    let lastError: unknown;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
        if (safe && (res.status === 429 || res.status >= 500)) {
          await res.body?.cancel();
          throw new NoyError(`HTTP ${res.status}`);
        }
        if (!res.ok) return res;
        // 响应头到达后仍可能超时或断线，完整读取后才算成功。
        let data: Uint8Array;
        if (opts.maxResponseBytes !== undefined && res.body) {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > opts.maxResponseBytes) {
                await reader.cancel();
                throw new NoyError(`图片超过下载大小上限（${opts.maxResponseBytes} 字节）`);
              }
              chunks.push(value);
            }
          } finally {
            reader.releaseLock();
          }
          data = Buffer.concat(chunks);
        } else {
          data = new Uint8Array(await res.arrayBuffer());
        }
        return new Response([204, 205, 304].includes(res.status) ? null : data, { status: res.status, statusText: res.statusText, headers: res.headers });
      } catch (err) {
        lastError = err;
        if (err instanceof NoyError && err.message.startsWith("图片超过下载大小上限")) throw err;
        const code = (err as { cause?: { code?: string } })?.cause?.code;
        const beforeConnect = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "");
        if (attempt < retries && (safe || beforeConnect)) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        const uncertain = !safe && !beforeConnect ? "；写操作结果不确定，请先检查站点状态，避免重复提交" : "";
        throw new NoyError(`请求失败：${url}（尝试 ${attempt + 1} 次）—— ${describe(lastError)}${uncertain}`);
      }
    }
    throw new NoyError(`请求失败：${url} —— ${describe(lastError)}`);
  }

  private async parse<T>(res: Response, path: string): Promise<T> {
    if (!res.ok) {
      const uncertain = res.status >= 500 ? "；写操作可能已经执行，请先检查站点状态，避免重复提交" : "";
      throw new NoyError(`HTTP ${res.status}：${path}${uncertain}`);
    }
    const raw = await res.text();
    if (!raw.trim()) throw new NoyError(`空响应：${path}（HTTP ${res.status}）`);
    try {
      return JSON.parse(raw) as T;
    } catch {
      const snippet = raw.slice(0, 200).replace(/\s+/g, " ");
      throw new NoyError(`非 JSON 响应：${path}（HTTP ${res.status}）：${snippet}`);
    }
  }

  /**
   * 统一的状态检查。
   * `login` 一定是鉴权问题；`error` 是内容被拒 / 参数不对；其它未知字符串原样报错。
   * 数字状态（签到 200/500）不在这里判断，交给调用方。
   */
  private raiseForStatus(payload: unknown, path: string): void {
    const status = (payload as Json | undefined)?.status;
    if (status === "login") throw new NoyAuthError();
    if (typeof status !== "string") return;
    if (["ok", "success", "logout"].includes(status)) return;
    if (status === "error") {
      throw new NoyApiError(
        `接口返回 status=error：${path}。常见原因：内容被拒（长度 / 敏感词）、频率限制、必填参数缺失`,
        status,
        payload,
      );
    }
    throw new NoyApiError(`接口返回 status=${status}：${path}`, status, payload);
  }

  /**
   * 带登录态的请求包装：
   * - 发送前热刷新会话文件（其他进程重新登录后，本次调用直接用新 cookie）；
   * - 若站点返回 status=login 且会话文件已经更新，用新 cookie 自动重试一次
   *   （login 表示未登录、请求未执行，重试安全）。
   */
  private async withSession<T>(send: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await refreshStoredSession(this.cfg).catch(() => false);
      try {
        return await send();
      } catch (err) {
        if (attempt === 0 && err instanceof NoyAuthError) {
          const previous = this.cfg.session;
          const refreshed = await refreshStoredSession(this.cfg).catch(() => false);
          if (refreshed && this.cfg.session && this.cfg.session !== previous) continue;
        }
        throw err;
      }
    }
    throw new NoyAuthError();
  }

  /** 发一个表单请求并校验业务状态；数组值会编码成重复同名表单字段 */
  async post<T = Json>(path: string, form: FormBody = {}, opts: RequestOptions = {}): Promise<T> {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(form)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) if (item !== null && item !== undefined) body.append(key, String(item));
      } else {
        body.set(key, String(value));
      }
    }
    const url = path.startsWith("http") ? path : `${this.cfg.baseUrl}${path}`;
    return this.withSession(async () => {
      const res = await this.request(
        url,
        { method: "POST", headers: this.headers(this.adult(opts.adult), true), body: body.toString() },
        opts,
      );
      const payload = await this.parse<T>(res, path);
      this.raiseForStatus(payload, path);
      return payload;
    });
  }

  /** 发 JSON 请求体的 POST（目前仅 /api/v4/favorites/chapter_updates 使用） */
  async postJson<T = Json>(path: string, payload: unknown, opts: RequestOptions = {}): Promise<T> {
    const url = path.startsWith("http") ? path : `${this.cfg.baseUrl}${path}`;
    return this.withSession(async () => {
      const headers = this.headers(this.adult(opts.adult), true);
      headers["content-type"] = "application/json";
      const res = await this.request(url, { method: "POST", headers, body: JSON.stringify(payload) }, opts);
      const data = await this.parse<T>(res, path);
      this.raiseForStatus(data, path);
      return data;
    });
  }

  /** 发 GET 请求（书籍详情 / 评论是 GET，这点和社区接口不同） */
  async get<T = Json>(path: string, opts: RequestOptions = {}): Promise<T> {
    const url = path.startsWith("http") ? path : `${this.cfg.baseUrl}${path}`;
    return this.withSession(async () => {
      const headers = this.headers(this.adult(opts.adult), true);
      delete headers["content-type"];
      const res = await this.request(url, { method: "GET", headers }, opts);
      const payload = await this.parse<T>(res, path);
      this.raiseForStatus(payload, path);
      return payload;
    });
  }

  /** 用一个已吊销风险的 cookie 换新 cookie；仅在 NOY_ALLOW_PASSWORD_LOGIN=true 时由工具调用 */
  async login(email: string, password: string): Promise<string> {
    const body = new URLSearchParams({ user: email, pass: password });
    const headers = this.headers(this.adult(), false);
    delete headers.cookie;
    const res = await this.request(
      `${this.cfg.baseUrl}/api/login`,
      { method: "POST", headers, body: body.toString() },
      { timeoutMs: this.cfg.timeoutMs },
    );
    const payload = await this.parse<Json>(res, "/api/login");
    this.raiseForStatus(payload, "/api/login");

    const raw = typeof (res.headers as any).getSetCookie === "function"
      ? ((res.headers as any).getSetCookie() as string[]).join("\n")
      : (res.headers.get("set-cookie") ?? "");
    const match = raw.match(/NOY_SESSION=([^;]+)/);
    if (!match?.[1]) throw new NoyError("登录返回 ok，但没有下发 NOY_SESSION");
    return match[1];
  }

  // ------------------------------------------------------------------ 首页 / 用户

  /** 首页聚合。v=3 才会返回 stream（番剧推荐），不带则这个 key 直接不存在 */
  home(adult?: boolean, includeStream = true): Promise<Json> {
    const form: FormBody = includeStream ? { v: 3, stream_all: 1 } : {};
    return this.post("/api/home", form, { adult, retry: 2 });
  }

  ads(adult?: boolean): Promise<Json> {
    return this.post("/api/v3/ads", {}, { adult, retry: 2 });
  }

  /** 最轻的会话探活：无副作用、返回小 */
  userinfo(adult?: boolean): Promise<Json> {
    return this.post("/api/v3/userinfo", {}, { adult, retry: 2 });
  }

  /** 徽章全集 + 佩戴中的 ID 列表（`show`，字符串数组） */
  badges(): Promise<Json> {
    return this.post("/api/badge", {}, { retry: 2 });
  }

  setBadgeShow(badgeId: number | string): Promise<Json> {
    return this.post("/api/v3/set_badge_show", { id: badgeId });
  }

  // ------------------------------------------------------------------ 签到

  signinRecord(): Promise<Json> {
    return this.post("/api/v4/signin/record", {}, { retry: 2 });
  }

  /** 重复签到会返回数字 status=500，不算异常，由调用方判断 */
  signinSign(): Promise<Json> {
    return this.post("/api/v4/signin/sign", {});
  }

  // ------------------------------------------------------------------ 书籍

  /** 书籍详情：info + 推荐 + 章节（按分类）+ 首屏评论 + 售价 */
  bookDetail(bid: number | string, adult?: boolean): Promise<Json> {
    return this.get(`/api/v4/book/${bid}`, { adult, retry: 2 });
  }

  /** 书籍评论（分页）；结构与帖子评论一致，但主键叫 cid */
  bookComments(bid: number | string, page = 1, adult?: boolean): Promise<Json> {
    return this.get(`/api/v4/comment/book/${bid}/comments?page=${page}`, { adult, retry: 2 });
  }

  // ------------------------------------------------------------------ 社区

  /**
   * 社区列表。`filter` 就是站内的「过滤」= **帖子搜索**（匹配标题 / 正文 / 作者名），
   * 命中数会体现在响应的 `len` 上。
   */
  communityList(input: { page?: number; type?: string; filter?: string; adult?: boolean } = {}): Promise<Json> {
    return this.post(
      "/api/v3/community_list",
      { page: input.page ?? 1, type: input.type ?? "new", filter: input.filter ?? "" },
      { adult: input.adult, retry: 2 },
    );
  }

  postDetail(postId: number | string, adult?: boolean): Promise<Json> {
    return this.post(`/api/v4/community/post/${postId}`, {}, { adult, retry: 2 });
  }

  postComments(postId: number | string, page = 1, adult?: boolean): Promise<Json> {
    return this.post(`/api/v4/community/post/${postId}/comments`, { page }, { adult, retry: 2 });
  }

  commentReplies(postId: number | string, rid: number | string, page = 1, adult?: boolean): Promise<Json> {
    return this.post(
      `/api/v4/community/post/${postId}/comment/${rid}/replies`,
      { page },
      { adult, retry: 2 },
    );
  }

  /** replyToRid = -1 发顶层评论；填评论 rid = 楼中楼回复 */
  reply(input: { postId: number | string; text: string; replyToRid?: number; platform?: string; adult?: boolean }): Promise<Json> {
    return this.post(`/api/v4/community/post/${input.postId}/reply`, {
      reply_id: input.replyToRid ?? -1,
      text: input.text,
      platform: input.platform ?? "web",
      hide_ip: "false",
    }, { adult: input.adult });
  }

  editPost(input: { postId: number | string; title: string; content: string; platform?: string; adult?: boolean }): Promise<Json> {
    return this.post("/api/v3/edit_community_post", {
      id: input.postId,
      title: input.title,
      content: input.content,
      platform: input.platform ?? "web",
    }, { adult: input.adult });
  }

  /**
   * 删除自己的内容（帖子 / 评论）。
   * 端点在前端 bundle 里不存在（web UI 只有评论删除按钮），2026-10-31 盲测确认：
   * `item=community` 删帖、`item=community_reply` 删评论（顶层与楼中楼同参数）。
   *
   * ⚠️ 服务端**完全不校验**：不存在的 id、非法 item、重复删除都返回 `{"status":"ok"}`。
   */
  removeContent(input: { id: number | string; item: "community" | "community_reply"; adult?: boolean }): Promise<Json> {
    return this.post("/api/v3/remove_content", { id: input.id, item: input.item }, { adult: input.adult });
  }

  /** 开关式：调一次切换一次 */
  like(cid: number | string, adult?: boolean): Promise<Json> {
    return this.post("/api/v3/community_like", { cid }, { adult });
  }

  createPost(input: { title: string; content: string; imageRefs?: string[]; platform?: string; adult?: boolean }): Promise<Json> {
    const form: FormBody = {
      title: input.title,
      content: input.content,
      platform: input.platform ?? "web",
    };
    if (input.imageRefs?.length) form.image = JSON.stringify(input.imageRefs);
    return this.post("/api/v3/send_community", form, { adult: input.adult });
  }

  // ------------------------------------------------------------------ 讯息

  messages(input: { type: "reply" | "community_reply" | "sysmsg"; page?: number }): Promise<Json> {
    return this.post("/api/v3/get_msg", { page: input.page ?? 1, type: input.type, v: 3 }, { retry: 2 });
  }

  msgCount(): Promise<Json> {
    return this.post("/api/v4/msg/count", {}, { retry: 2 });
  }

  // ------------------------------------------------------------------ 收藏

  favorites(input: { page?: number; class?: string; filter?: string; adult?: boolean } = {}): Promise<Json> {
    const cls = input.class === "all" ? "" : input.class ?? "";
    return this.post(
      "/api/v4/favorites/get",
      { page: input.page ?? 1, class: cls, filter: input.filter ?? "" },
      { adult: input.adult, retry: 2 },
    );
  }

  toggleFavorite(bid: number | string, adult?: boolean): Promise<Json> {
    return this.post("/api/v4/favorites/toggle", { bid }, { adult });
  }

  addFavorite(bid: number | string, classId: string, adult?: boolean): Promise<Json> {
    return this.post("/api/v4/favorites/add", { bid, class_id: classId }, { adult });
  }

  deleteFavorite(bid: number | string, adult?: boolean): Promise<Json> {
    return this.post("/api/v4/favorites/delete", { bid }, { adult });
  }

  changeFavoriteClass(bid: number | string, cls: string, adult?: boolean): Promise<Json> {
    return this.post("/api/v4/favorites/change", { bid, class: cls }, { adult });
  }

  changeFavoriteClassBatch(bookIds: Array<number | string>, cls: string, adult?: boolean): Promise<Json> {
    return this.post("/api/v4/favorites/change/batch", { book_ids: bookIds, class: cls }, { adult });
  }

  deleteFavoriteBatch(bookIds: Array<number | string>, type = "book", adult?: boolean): Promise<Json> {
    return this.post("/api/v4/favorites/delete/batch", { book_ids: bookIds, type }, { adult });
  }

  favoriteClasses(): Promise<Json> {
    return this.post("/api/v4/favorites/class/get", {}, { retry: 2 });
  }

  addFavoriteClass(name: string): Promise<Json> {
    return this.post("/api/v4/favorites/class/add", { name });
  }

  editFavoriteClass(classId: string, name: string): Promise<Json> {
    return this.post("/api/v4/favorites/class/edit", { class_id: classId, name });
  }

  deleteFavoriteClass(classId: string): Promise<Json> {
    return this.post("/api/v4/favorites/class/delete", { class_id: classId });
  }

  favoritesStream(page = 1, streamAll = 1, adult?: boolean): Promise<Json> {
    return this.post("/api/v4/favorites/stream/get", { page, stream_all: streamAll }, { adult, retry: 2 });
  }

  favoriteChapterUpdates(bids: Array<number | string>): Promise<Json> {
    return this.postJson("/api/v4/favorites/chapter_updates", { bids }, { retry: 2 });
  }

  toggleStreamFavorite(sid: number | string, adult?: boolean): Promise<Json> {
    return this.post("/api/v3/stream_toggle_fav", { sid }, { adult });
  }

  // ------------------------------------------------------------------ 推送 / 阅读 / 历史

  pushList(kind: "all" | "unread" = "all"): Promise<Json> {
    return this.get(kind === "unread" ? "/api/v4/push/unread" : "/api/v4/push", { retry: 2 });
  }

  setPushRead(comicId: number | string): Promise<Json> {
    return this.post("/api/v4/push/set/read", { comic_id: comicId });
  }

  readingProgress(bid: number | string): Promise<Json> {
    return this.get(`/api/v4/sync/reading/${bid}`, { retry: 2 });
  }

  syncReading(bid: number | string, chapterId: number | string): Promise<Json> {
    return this.post("/api/v4/sync/reading", { bid, chapter_id: chapterId });
  }

  history(start = 0): Promise<Json> {
    return this.post("/api/v3/history", { start }, { retry: 2 });
  }

  clearHistory(): Promise<Json> {
    return this.post("/api/v3/history/clear", {});
  }

  // ------------------------------------------------------------------ 积分 / 商店

  pointRecords(page = 1): Promise<Json> {
    return this.post("/api/v3/point_record", { page }, { retry: 2 });
  }

  storeList(page = 1): Promise<Json> {
    return this.post("/api/v3/store_list", { page }, { retry: 2 });
  }

  buyStore(id: number | string): Promise<Json> {
    return this.post("/api/v3/buy_store", { id });
  }

  // ------------------------------------------------------------------ 搜索 / 分类 / 榜单 / 動畫

  searchBooks(input: {
    value: string;
    mode?: string;
    sort?: string;
    type?: string;
    finished?: string;
    page?: number;
    adult?: boolean;
  }): Promise<Json> {
    const norm = (value: string | undefined, fallback: string) => (!value || value === fallback ? "" : value);
    return this.post(
      "/api/v4/search/fetch",
      {
        value: input.value,
        mode: norm(input.mode, "default"),
        sort: norm(input.sort, "default"),
        type: norm(input.type, "all"),
        finished: norm(input.finished, "all"),
        page: input.page ?? 1,
      },
      { adult: input.adult, retry: 2 },
    );
  }

  bigTagList(adult?: boolean): Promise<Json> {
    return this.post("/api/bigtaglist", {}, { adult, retry: 2 });
  }

  bookList(page = 1, sort = "new", finished = "", adult?: boolean): Promise<Json> {
    return this.post("/api/b1/booklist", { page, sort, finished }, { adult, retry: 2 });
  }

  randomBooks(adult?: boolean): Promise<Json> {
    return this.post("/api/v4/book/random", {}, { adult, retry: 2 });
  }

  readLeaderboard(page = 1, type = "day", adult?: boolean): Promise<Json> {
    return this.post("/api/readLeaderboard", { page, type }, { adult, retry: 2 });
  }

  favLeaderboard(page = 1, type = "day", adult?: boolean): Promise<Json> {
    return this.post("/api/favLeaderboard", { page, type }, { adult, retry: 2 });
  }

  proportion(page = 1, adult?: boolean): Promise<Json> {
    return this.post("/api/proportion", { page }, { adult, retry: 2 });
  }

  favoritesRecommend(page = 1, adult?: boolean): Promise<Json> {
    return this.post("/api/favoritesrecommend", { page }, { adult, retry: 2 });
  }

  streamList(page = 1, streamAll = 1, adult?: boolean): Promise<Json> {
    return this.post("/api/v3/stream_list", { page, stream_all: streamAll }, { adult, retry: 2 });
  }

  streamInfo(sid: number | string, version?: number, adult?: boolean): Promise<Json> {
    const form: FormBody = { sid, stream_all: 1 };
    if (version !== undefined && version !== null) form.version = version;
    return this.post("/api/v3/stream_info", form, { adult, retry: 2 });
  }

  streamHash(sid: number | string, page = 1, adult?: boolean): Promise<Json> {
    return this.post("/api/v3/get_stream_hash", { sid, page }, { adult, retry: 2 });
  }

  // ------------------------------------------------------------------ 图床

  imageToken(): Promise<Json> {
    return this.post("/api/get_image_bucket_token", {});
  }

  /**
   * 上传一张图，返回文件名与发帖用的引用。
   * token 是一次性的，每张图重新换；请求**不带 Cookie**。
   */
  async uploadImage(input: UploadInput): Promise<UploadResult> {
    const tokenPayload = await this.imageToken();
    const token = tokenPayload.token;
    if (typeof token !== "string" || !token) throw new NoyError("换图床 token 失败：响应里没有 token");

    const form = new FormData();
    form.set("token", token);
    form.set("file", new Blob([input.data], { type: input.mime }), input.fileName);

    const res = await this.request(
      `${this.cfg.bucketUrl}${input.path ?? "/api/upload_image"}`,
      {
        method: "POST",
        body: form,
        headers: {
          // 注意：不设 content-type，让 fetch 自己生成 boundary；也不要带 Cookie
          origin: this.cfg.baseUrl,
          referer: `${this.cfg.baseUrl}/`,
          "allow-adult": this.adult(input.adult) ? "true" : "false",
          "user-agent": `noyacg-mcp/${VERSION}`,
        },
      },
      { timeoutMs: this.cfg.uploadTimeoutMs },
    );

    const payload = await this.parse<Json>(res, `bucket${input.path ?? "/api/upload_image"}`);
    if (payload.status !== "ok") {
      throw new NoyApiError(
        `图床上传失败：status=${String(payload.status)}。token 过期/无效时重新换 token；HTTP ${res.status}`,
        payload.status,
        payload,
      );
    }
    const file = typeof payload.file === "string" ? payload.file : "";
    if (!file && (input.expectFile ?? true)) throw new NoyError("图床返回 ok，但没有 file 字段");
    // 头像 / 背景图端点只回 status: ok，服务端自己把文件写进资料，所以这里 file 可能为空
    return { file, imageRef: file ? `image/${file}` : "" };
  }

  /**
   * 上传头像 / 背景图。
   * 走 `/bucket/api/upload_avatar`、`/bucket/api/upload_bg`（与 upload_image 同一套 token + multipart），
   * 服务端会直接把新文件写进 `userinfo.Avatar` / `userinfo.Bg`，没有额外的保存接口。
   */
  async uploadProfileImage(kind: ProfileImageKind, input: Omit<UploadInput, "path">): Promise<UploadResult> {
    // 注意：upload_avatar / upload_bg 的响应是 `{"status":"ok"}`，没有 file 字段
    return this.uploadImage({ ...input, path: `/api/upload_${kind}`, expectFile: false });
  }

  /**
   * 把图片 URL（或相对路径）解析成图床/站点的绝对地址。
   * 只允许本站域名，避免这个工具被当成通用代理。
   */
  resolveImageUrl(source: string): string {
    const raw = source.trim();
    let url: URL;
    if (/^https?:\/\//i.test(raw)) {
      url = new URL(raw);
    } else if (raw.startsWith("stickers/")) {
      url = new URL(`${this.cfg.baseUrl}/${raw.replace(/^\/+/, "")}`);
    } else if (/^(image|avatar|bg)\//.test(raw)) {
      url = new URL(`${this.cfg.bucketUrl}/${raw}`);
    } else {
      url = new URL(`${this.cfg.bucketUrl}/image/${raw.replace(/^\/+/, "")}`);
    }
    const allowed = new Set([new URL(this.cfg.baseUrl).origin, new URL(this.cfg.bucketUrl).origin]);
    if (url.username || url.password || !allowed.has(url.origin)) {
      throw new NoyError(`只允许下载本站图片：${url.host} 不在白名单内`);
    }
    return url.href;
  }

  /**
   * 下载图片（带 Referer / Origin 绕过图床防盗链）。
   * 直接 GET 图床会 403 —— 浏览器能看是因为它自动带了 Referer。
   */
  async downloadImage(source: string): Promise<{ buffer: Buffer; mimeType: string; url: string }> {
    let url = this.resolveImageUrl(source);
    let res: Response;
    for (let redirects = 0; ; redirects += 1) {
      res = await this.request(
        url,
        {
          method: "GET",
          redirect: "manual",
          headers: {
            accept: "image/avif,image/webp,image/*,*/*;q=0.8",
            referer: `${this.cfg.baseUrl}/`,
            origin: this.cfg.baseUrl,
            "user-agent": `noyacg-mcp/${VERSION}`,
          },
        },
        { timeoutMs: this.cfg.uploadTimeoutMs, maxResponseBytes: 20 * 1024 * 1024 },
      );
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      const location = res.headers.get("location");
      await res.body?.cancel();
      if (!location || redirects >= 5) throw new NoyError("图片重定向无效或次数过多");
      url = this.resolveImageUrl(new URL(location, url).href);
    }

    if (res.status === 403) {
      throw new NoyError(
        "图床返回 403（防盗链）：直接用 URL 抓取会被拒，本工具会自动带 Referer；" +
          "如果仍失败，把完整 URL 传进来，或先用 noy_read_post 确认图片路径。",
      );
    }
    if (!res.ok) throw new NoyError(`下载图片失败：HTTP ${res.status}（${url}）`);

    const mimeType = (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim();
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!mimeType.startsWith("image/")) {
      throw new NoyError(`这个地址返回的不是图片（${mimeType}）：${url}`);
    }
    return { buffer, mimeType, url };
  }

  /** 相对路径（如 `avatar/x.webp`）→ 绝对 URL */
  bucketImageUrl(relative: string | undefined | null): string | null {
    if (!relative) return null;
    if (/^https?:\/\//i.test(relative)) return relative;
    // 接口给的都是「相对图床根目录」的路径，原样拼接即可：
    //   image/xxx.webp  → https://bucket.noymanga.com/image/xxx.webp
    //   avatar/xxx.webp → https://bucket.noymanga.com/avatar/xxx.webp
    //   bg/xxx.webp     → https://bucket.noymanga.com/bg/xxx.webp
    // 注意不要统一加 /image/ 前缀，那样 avatar/bg 会返回 JSON 而不是图片。
    return `${this.cfg.bucketUrl}/${relative.replace(/^\/+/, "")}`;
  }
}
