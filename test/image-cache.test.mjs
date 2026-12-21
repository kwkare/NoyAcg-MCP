import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadConfig } from "../dist/config.js";
import { pruneImageCache } from "../dist/image-cache.js";

const DAY = 86_400_000;

describe("图片缓存清理配置", () => {
  it("默认保留 7 天，支持自定义天数与 0/off 关闭", () => {
    assert.equal(loadConfig({ NOY_AUDIT_LOG: "" }).imageCacheMaxAgeDays, 7);
    assert.equal(loadConfig({ NOY_AUDIT_LOG: "", NOY_IMAGE_CACHE_MAX_AGE_DAYS: "3" }).imageCacheMaxAgeDays, 3);
    assert.equal(loadConfig({ NOY_AUDIT_LOG: "", NOY_IMAGE_CACHE_MAX_AGE_DAYS: "1.5" }).imageCacheMaxAgeDays, 1.5);
    assert.equal(loadConfig({ NOY_AUDIT_LOG: "", NOY_IMAGE_CACHE_MAX_AGE_DAYS: "0" }).imageCacheMaxAgeDays, 0);
    assert.equal(loadConfig({ NOY_AUDIT_LOG: "", NOY_IMAGE_CACHE_MAX_AGE_DAYS: "off" }).imageCacheMaxAgeDays, 0);
    assert.equal(loadConfig({ NOY_AUDIT_LOG: "", NOY_IMAGE_CACHE_MAX_AGE_DAYS: "garbage" }).imageCacheMaxAgeDays, 7);
  });
});

describe("pruneImageCache", () => {
  let dir;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "noyacg-image-cache-"));
  });

  after(() => rm(dir, { recursive: true, force: true }));

  it("删除过期的普通文件，保留新文件、目录与符号链接", async () => {
    const oldFile = join(dir, "old.webp");
    const freshFile = join(dir, "fresh.webp");
    const nestedDir = join(dir, "nested");
    const nestedOld = join(nestedDir, "nested-old.webp");
    const linkFile = join(dir, "link.webp");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(oldFile, "old");
    await writeFile(freshFile, "fresh");
    await writeFile(nestedOld, "nested-old");
    await symlink(oldFile, linkFile);

    const now = Date.now();
    const oldTime = new Date(now - 8 * DAY);
    const freshTime = new Date(now - DAY);
    await utimes(oldFile, oldTime, oldTime);
    await utimes(nestedOld, oldTime, oldTime);
    await utimes(freshFile, freshTime, freshTime);

    const result = await pruneImageCache(dir, 7 * DAY, now);
    assert.equal(result.scanned, 2, "只统计一级普通文件（old + fresh）");
    assert.equal(result.removed, 1);
    assert.equal(result.failed, 0);
    await assert.rejects(stat(oldFile), { code: "ENOENT" });
    assert.ok((await stat(freshFile)).isFile());
    assert.ok((await stat(nestedOld)).isFile(), "子目录里的文件不处理");
    assert.ok((await lstat(linkFile)).isSymbolicLink(), "符号链接本身不删除");
  });

  it("自定义保留天数生效", async () => {
    const dir2 = await mkdtemp(join(tmpdir(), "noyacg-image-cache-2-"));
    try {
      const file = join(dir2, "two-days.webp");
      await writeFile(file, "x");
      const now = Date.now();
      const twoDaysAgo = new Date(now - 2 * DAY);
      await utimes(file, twoDaysAgo, twoDaysAgo);
      const result = await pruneImageCache(dir2, 1 * DAY, now);
      assert.equal(result.removed, 1);
      await assert.rejects(stat(file), { code: "ENOENT" });
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }
  });

  it("maxAge <= 0 禁用清理；目录不存在时不报错", async () => {
    const file = join(dir, "keep.webp");
    await writeFile(file, "x");
    const oldTime = new Date(Date.now() - 30 * DAY);
    await utimes(file, oldTime, oldTime);
    assert.deepEqual(await pruneImageCache(dir, 0), { scanned: 0, removed: 0, failed: 0 });
    assert.ok((await stat(file)).isFile());
    const missing = await pruneImageCache(join(dir, "does-not-exist"), DAY);
    assert.deepEqual(missing, { scanned: 0, removed: 0, failed: 0 });
  });
});
