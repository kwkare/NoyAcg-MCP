import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  /** 站点根地址，默认 https://noymanga.com（可用 NOY_BASE_URL 指向测试环境） */
  baseUrl: string;
  /** 图床根地址，只用于上传和拼图片 URL */
  bucketUrl: string;
  /** NOY_SESSION 的值（已去掉 `NOY_SESSION=` 前缀），没配时为 null */
  session: string | null;
  /** 请求头 allow-adult 的默认值，工具参数可覆盖 */
  defaultAdult: boolean;
  /** 普通请求超时 */
  timeoutMs: number;
  /** 上传超时（图床会转码，给宽一点） */
  uploadTimeoutMs: number;
  /** 单张图片大小上限 */
  maxUploadBytes: number;
  /** 写操作审计日志路径；null = 不落盘 */
  auditLog: string | null;
  /** 只注册只读工具 */
  readonly: boolean;
  /** 是否允许暴露账号密码登录工具（默认关闭） */
  allowPasswordLogin: boolean;
  /** 本地会话文件（浏览器登录后写这里） */
  sessionFile: string;
  /** 当前 session 从哪来：环境变量 / 本地文件 / 账号密码登录（仅内存） */
  sessionSource: "env" | "file" | "login" | null;
  /** 从本地文件读到时的元信息（uid / username / savedAt） */
  sessionMeta?: { uid?: number; username?: string; savedAt?: string };
  /** 浏览器登录用的独立 profile 目录 */
  browserProfile: string;
  /** 指定浏览器通道（chrome / msedge / chromium），不指定则自动探测 */
  browserChannel?: string;
  /** 浏览器登录是否无头（一般只有 CI 用） */
  browserHeadless: boolean;
  /** 是否注册 noy_browser_login 工具；无桌面环境可关掉 */
  browserLoginEnabled: boolean;
  /** 两次评论之间的最小间隔（站点有冷却，太频繁会 status=error） */
  commentCooldownMs: number;
  /** 图片下载缓存目录（给 agent 读图用） */
  imageCacheDir: string;
  /** 图片缓存保留天数；0 表示不清理 */
  imageCacheMaxAgeDays: number;
}

function bool(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off", ""].includes(v)) return false;
  return fallback;
}

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 正数或 0；0 / off / false 表示禁用；空或非法值用 fallback */
function days(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const v = value.trim().toLowerCase();
  if (["0", "off", "false", "no"].includes(v)) return 0;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function stripSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** `NOY_SESSION` 允许直接粘贴 `NOY_SESSION=xxx` 整段，这里统一去掉前缀 */
export function normalizeSession(raw: string | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;
  if (value.startsWith("NOY_SESSION=")) value = value.slice("NOY_SESSION=".length);
  value = value.replace(/^["']|["']$/g, "").trim();
  return value.length > 0 ? value : null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = join(homedir(), ".noyacg-mcp");
  const session = normalizeSession(env.NOY_SESSION);
  const defaultAudit = join(home, "audit.jsonl");
  const auditSetting = env.NOY_AUDIT_LOG;
  const auditLog =
    auditSetting === undefined
      ? defaultAudit
      : auditSetting.trim() === "" || auditSetting.trim().toLowerCase() === "off"
        ? null
        : auditSetting.trim();

  return {
    baseUrl: stripSlash(env.NOY_BASE_URL?.trim() || "https://noymanga.com"),
    bucketUrl: stripSlash(env.NOY_BUCKET_URL?.trim() || "https://bucket.noymanga.com"),
    session,
    defaultAdult: bool(env.NOY_ALLOW_ADULT, false),
    timeoutMs: num(env.NOY_TIMEOUT_MS, 30_000),
    uploadTimeoutMs: num(env.NOY_UPLOAD_TIMEOUT_MS, 120_000),
    maxUploadBytes: num(env.NOY_MAX_UPLOAD_MB, 20) * 1024 * 1024,
    auditLog,
    readonly: bool(env.NOY_READONLY, false),
    allowPasswordLogin: bool(env.NOY_ALLOW_PASSWORD_LOGIN, false),
    sessionFile: env.NOY_SESSION_FILE?.trim() || join(home, "session.json"),
    sessionSource: session ? "env" : null,
    browserProfile: env.NOY_BROWSER_PROFILE?.trim() || join(home, "browser"),
    browserChannel: env.NOY_BROWSER?.trim() || undefined,
    browserHeadless: bool(env.NOY_BROWSER_HEADLESS, false),
    browserLoginEnabled: !bool(env.NOY_DISABLE_BROWSER_LOGIN, false),
    commentCooldownMs: num(env.NOY_COMMENT_COOLDOWN_MS, 25_000),
    imageCacheDir: env.NOY_IMAGE_CACHE_DIR?.trim() || join(home, "images"),
    imageCacheMaxAgeDays: days(env.NOY_IMAGE_CACHE_MAX_AGE_DAYS, 7),
  };
}
