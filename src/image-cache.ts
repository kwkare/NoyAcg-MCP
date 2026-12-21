import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface PruneResult {
  /** 扫描到的普通文件数量 */
  scanned: number;
  /** 成功删除的过期文件数量 */
  removed: number;
  /** 删除失败的文件数量（不含已消失的 ENOENT） */
  failed: number;
}

/**
 * 清理图片缓存目录中超过 maxAgeMs 的普通文件。
 *
 * 只扫描 dir 的一级子项：目录与符号链接都跳过；不创建目录；不抛异常。
 * 适合在启动与下载图片后作为 best-effort 维护任务调用。
 */
export async function pruneImageCache(
  dir: string,
  maxAgeMs: number,
  now: number = Date.now(),
): Promise<PruneResult> {
  const result: PruneResult = { scanned: 0, removed: 0, failed: 0 };
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return result;

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") result.failed += 1;
    return result;
  }

  const cutoff = now - maxAgeMs;
  for (const entry of entries) {
    // Dirent.isFile() 对目录和符号链接都返回 false，避免跟随链接删到缓存目录之外
    if (!entry.isFile()) continue;
    result.scanned += 1;
    const filePath = join(dir, entry.name);
    try {
      const info = await lstat(filePath);
      if (!info.isFile()) continue;
      if (info.mtimeMs >= cutoff) continue;
      await unlink(filePath);
      result.removed += 1;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      result.failed += 1;
    }
  }
  return result;
}
