import { chmod, mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Config } from "./config.js";

/**
 * 本地会话文件。
 *
 * 目的是「配一次就不用再碰 cookie」：浏览器登录 → 抓 cookie → 存到
 * `~/.noyacg-mcp/session.json`（0600），MCP server 启动时自动读取。
 * 环境变量 NOY_SESSION 仍然优先级最高，方便临时切换账号。
 */
export interface StoredSession {
  cookie: string;
  uid?: number;
  username?: string;
  baseUrl?: string;
  savedAt: string;
  source?: string;
}

export function sessionFilePath(cfg?: Config): string {
  return cfg?.sessionFile ?? process.env.NOY_SESSION_FILE ?? join(homedir(), ".noyacg-mcp", "session.json");
}

interface FileStamp {
  mtimeMs: number;
  size: number;
  ino: number;
}

/** 每个 Config 记住上次读到的会话文件状态，用于热刷新时跳过未变化的文件 */
const stamps = new WeakMap<Config, FileStamp>();

function sameStamp(a: FileStamp | undefined, b: FileStamp): boolean {
  return Boolean(a && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino);
}

export async function readStoredSession(cfg?: Config): Promise<StoredSession | null> {
  try {
    const raw = await readFile(sessionFilePath(cfg), "utf8");
    const parsed = JSON.parse(raw) as StoredSession;
    if (!parsed?.cookie || typeof parsed.cookie !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function writeStoredSession(session: StoredSession, cfg?: Config): Promise<string> {
  const path = sessionFilePath(cfg);
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // 原子写入：先写同目录临时文件再 rename，避免热读取时读到半截 JSON
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(session, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    // Windows 上 chmod 基本无意义，忽略失败
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  if (cfg) stamps.delete(cfg);
  return path;
}

export async function clearStoredSession(cfg?: Config): Promise<boolean> {
  if (cfg) stamps.delete(cfg);
  const path = sessionFilePath(cfg);
  try {
    await rm(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 热刷新：会话文件被其他进程（如命令行 `noyacg-mcp login`）更新后，
 * 把新 cookie 同步进当前 MCP 进程的 cfg，无需重启/重载 MCP 客户端。
 *
 * 返回 true 表示 cfg.session（或来源）发生了变化。
 * - 环境变量 NOY_SESSION、账号密码登录（sessionSource=env/login）优先级更高，不被文件覆盖；
 * - 文件被删除且当前来源是文件时，清空登录态；
 * - 文件损坏或尚在写入时保留现有会话，下次再试。
 */
export async function refreshStoredSession(cfg: Config): Promise<boolean> {
  if (cfg.sessionSource === "env" || cfg.sessionSource === "login") return false;
  const path = sessionFilePath(cfg);
  let info: FileStamp;
  try {
    const s = await stat(path);
    if (!s.isFile()) return false;
    info = { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      stamps.delete(cfg);
      if (cfg.sessionSource === "file" && cfg.session !== null) {
        cfg.session = null;
        cfg.sessionSource = null;
        cfg.sessionMeta = undefined;
        return true;
      }
    }
    return false;
  }
  if (sameStamp(stamps.get(cfg), info)) return false;
  const stored = await readStoredSession(cfg);
  if (!stored) return false;
  stamps.set(cfg, info);
  const changed = cfg.session !== stored.cookie || cfg.sessionSource !== "file";
  cfg.session = stored.cookie;
  cfg.sessionSource = "file";
  cfg.sessionMeta = { uid: stored.uid, username: stored.username, savedAt: stored.savedAt };
  return changed;
}

/**
 * 把本地会话灌进配置：环境变量优先，其次 session 文件。
 * 返回最终来源，方便启动日志与 `status` 子命令展示。
 */
export async function applyStoredSession(cfg: Config): Promise<"env" | "file" | null> {
  if (cfg.session) {
    cfg.sessionSource = "env";
    return "env";
  }
  const stored = await readStoredSession(cfg);
  if (!stored) return null;
  cfg.session = stored.cookie;
  cfg.sessionSource = "file";
  cfg.sessionMeta = stored;
  return "file";
}
