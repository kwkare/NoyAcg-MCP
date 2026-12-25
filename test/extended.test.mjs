import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { startMockSite } from "./mock-site.mjs";

async function startServer(env) {
  const child = spawn(process.execPath, ["dist/index.js"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NOY_SESSION: "test-session", ...env },
  });
  let buffer = "";
  let stderr = "";
  const pending = new Map();
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });
  let seq = 0;
  const request = (method, params) => {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`超时：${method}`)), 15_000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) reject(new Error(`${method}：${JSON.stringify(message.error)}`));
        else resolve(message.result);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };
  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
  const call = async (name, args = {}) => {
    const result = await request("tools/call", { name, arguments: args });
    return { text: result.content?.[0]?.text ?? "", isError: Boolean(result.isError) };
  };
  return { call, stderr: () => stderr, close: () => { child.stdin.end(); child.kill("SIGTERM"); } };
}

const formOf = (call) => Object.fromEntries(new URLSearchParams(call.body ?? ""));

describe("新增工具集成（收藏 / 搜索 / 榜单 / 動畫 / 阅读 / 积分 / 商店）", () => {
  let site;
  let server;
  const workDir = join(tmpdir(), `noyacg-mcp-ext-${process.pid}`);
  const auditPath = join(workDir, "audit.jsonl");

  before(async () => {
    site = await startMockSite();
    server = await startServer({
      NOY_BASE_URL: site.base,
      NOY_BUCKET_URL: site.base,
      NOY_AUDIT_LOG: auditPath,
      NOY_SESSION_FILE: join(workDir, "session.json"),
      NOY_IMAGE_CACHE_DIR: join(workDir, "images"),
      NOY_IMAGE_CACHE_MAX_AGE_DAYS: "7",
      NOY_TIMEOUT_MS: "5000",
    });
  });

  after(async () => {
    server.close();
    site.server.close();
    await rm(workDir, { recursive: true, force: true });
  });

  it("noy_search_books：参数归一化与结果格式", async () => {
    const res = await server.call("noy_search_books", { query: "狐" });
    assert.equal(res.isError, false, res.text);
    assert.match(res.text, /迷迷糊糊狐狸Q/);
    const call = site.state.calls.filter((c) => c.path === "/api/v4/search/fetch").at(-1);
    const form = formOf(call);
    assert.equal(form.value, "狐");
    assert.equal(form.mode, "");
    assert.equal(form.sort, "");
    assert.equal(form.type, "");
    assert.equal(form.finished, "");
    assert.equal(form.page, "1");

    await server.call("noy_search_books", { query: "戀愛", mode: "tag", sort: "favorites", type: "book", finished: "true", page: 2 });
    const form2 = formOf(site.state.calls.filter((c) => c.path === "/api/v4/search/fetch").at(-1));
    assert.equal(form2.mode, "tag");
    assert.equal(form2.sort, "favorites");
    assert.equal(form2.type, "book");
    assert.equal(form2.finished, "true");
    assert.equal(form2.page, "2");

    const stream = await server.call("noy_search_books", { query: "動畫", type: "stream" });
    assert.equal(stream.isError, false, stream.text);
    assert.match(stream.text, /動畫 sid 100/);
  });

  it("noy_list_tags / noy_browse_books：分类与各榜单视图", async () => {
    const tags = await server.call("noy_list_tags");
    assert.equal(tags.isError, false, tags.text);
    assert.match(tags.text, /奇幻/);
    assert.match(tags.text, /搜索词：戀愛/);

    const latest = await server.call("noy_browse_books", { view: "latest", sort: "favorites", finished: "true" });
    assert.equal(latest.isError, false, latest.text);
    assert.match(latest.text, /最新书/);
    const latestForm = formOf(site.state.calls.filter((c) => c.path === "/api/b1/booklist").at(-1));
    assert.equal(latestForm.sort, "favorites");
    assert.equal(latestForm.finished, "true");

    const readRank = await server.call("noy_browse_books", { view: "read_rank", period: "moon", page: 2 });
    assert.equal(readRank.isError, false, readRank.text);
    assert.match(readRank.text, /阅读排行榜（月榜）/);
    assert.equal(formOf(site.state.calls.filter((c) => c.path === "/api/readLeaderboard").at(-1)).type, "moon");

    const favRank = await server.call("noy_browse_books", { view: "fav_rank", period: "week" });
    assert.match(favRank.text, /收藏排行榜（週榜）/);
    assert.equal(formOf(site.state.calls.filter((c) => c.path === "/api/favLeaderboard").at(-1)).type, "week");

    for (const [view, path] of [
      ["proportion", "/api/proportion"],
      ["recommend", "/api/favoritesrecommend"],
    ]) {
      const res = await server.call("noy_browse_books", { view });
      assert.equal(res.isError, false, res.text);
      assert.ok(site.state.calls.some((c) => c.path === path));
    }
    const random = await server.call("noy_browse_books", { view: "random" });
    assert.equal(random.isError, false, random.text);
    assert.match(random.text, /随机书/);
    assert.ok(site.state.calls.some((c) => c.path === "/api/v4/book/random"));
  });

  it("收藏列表、分类 CRUD、单本收藏、批量移动与删除", async () => {
    const empty = await server.call("noy_list_favorites");
    assert.equal(empty.isError, false, empty.text);
    assert.match(empty.text, /总数 0/);
    const emptyClasses = await server.call("noy_list_favorite_classes");
    assert.match(emptyClasses.text, /还没有自定义分类/);

    const added = await server.call("noy_manage_favorite_class", { action: "add", name: "待看" });
    assert.equal(added.isError, false, added.text);
    const classes = await server.call("noy_list_favorite_classes");
    assert.match(classes.text, /待看/);
    assert.match(classes.text, /class-1/);

    const fav = await server.call("noy_favorite_book", { bid: 66377, action: "add", class_id: "class-1" });
    assert.equal(fav.isError, false, fav.text);
    assert.match(fav.text, /已收藏 Bid 66377/);
    assert.equal(formOf(site.state.calls.filter((c) => c.path === "/api/v4/favorites/add").at(-1)).class_id, "class-1");

    const listed = await server.call("noy_list_favorites");
    assert.equal(listed.isError, false, listed.text);
    assert.match(listed.text, /总数 1/);
    assert.match(listed.text, /66377/);

    const moved = await server.call("noy_move_favorites", { book_ids: [66377], class: "default" });
    assert.equal(moved.isError, false, moved.text);
    const batchCall = site.state.calls.filter((c) => c.path === "/api/v4/favorites/change/batch").at(-1);
    assert.deepEqual(new URLSearchParams(batchCall.body).getAll("book_ids"), ["66377"]);
    assert.equal(formOf(batchCall).class, "default");

    const defaultList = await server.call("noy_list_favorites", { class: "default" });
    assert.match(defaultList.text, /66377/);

    const editClass = await server.call("noy_manage_favorite_class", { action: "edit", class_id: "class-1", name: "新分类" });
    assert.equal(editClass.isError, false, editClass.text);
    assert.equal(site.state.favoriteClasses[0].name, "新分类");

    const blockedDelete = await server.call("noy_manage_favorite_class", { action: "delete", class_id: "class-1" });
    assert.equal(blockedDelete.isError, false, blockedDelete.text);
    assert.match(blockedDelete.text, /未执行/);
    const deletedClass = await server.call("noy_manage_favorite_class", { action: "delete", class_id: "class-1", confirm: true });
    assert.equal(deletedClass.isError, false, deletedClass.text);
    assert.equal(site.state.favoriteClasses.length, 0);

    // 再收藏并按批量删除（带 confirm 安全门 + 回读）
    await server.call("noy_favorite_book", { bid: 66377, action: "add" });
    const blockedRemove = await server.call("noy_remove_favorites", { book_ids: [66377], confirm: false });
    assert.match(blockedRemove.text, /未执行/);
    assert.ok(site.state.favorites[66377] !== undefined, "未确认时不能删除收藏");
    const removed = await server.call("noy_remove_favorites", { book_ids: [66377], confirm: true });
    assert.equal(removed.isError, false, removed.text);
    assert.match(removed.text, /回读确认/);
    assert.equal(site.state.favorites[66377], undefined);

    const toggle = await server.call("noy_favorite_book", { bid: 66377, action: "toggle" });
    assert.equal(toggle.isError, false, toggle.text);
    assert.match(toggle.text, /已收藏 Bid 66377/);
    const toggleOff = await server.call("noy_favorite_book", { bid: 66377, action: "toggle" });
    assert.match(toggleOff.text, /已取消收藏 Bid 66377/);
  });

  it("noy_favorite_updates：1~20 个 Bid 的 JSON 请求", async () => {
    const res = await server.call("noy_favorite_updates", { bids: [66377, 2] });
    assert.equal(res.isError, false, res.text);
    assert.match(res.text, /Bid 66377：无更新/);
    assert.match(res.text, /Bid 2：🆕 有更新/);
    const call = site.state.calls.filter((c) => c.path === "/api/v4/favorites/chapter_updates").at(-1);
    assert.match(String(call.body), /"bids":\[66377,2\]/);

    const tooMany = await server.call("noy_favorite_updates", { bids: Array.from({ length: 21 }, (_, i) => i + 1) });
    assert.equal(tooMany.isError, true);
  });

  it("動畫列表、详情、hash 与收藏 toggle；无权限提示", async () => {
    const list = await server.call("noy_list_streams");
    assert.equal(list.isError, false, list.text);
    assert.match(list.text, /學生會也有洞/);
    assert.equal(formOf(site.state.calls.filter((c) => c.path === "/api/v3/stream_list").at(-1)).stream_all, "1");

    const detail = await server.call("noy_stream_detail", { sid: 100, hash_page: 2 });
    assert.equal(detail.isError, false, detail.text);
    assert.match(detail.text, /https:\/\/stream\.test/);
    assert.match(detail.text, /播放 hash（page=2）：hash-2/);

    const on = await server.call("noy_toggle_stream_favorite", { sid: 100 });
    assert.equal(on.isError, false, on.text);
    assert.match(on.text, /已收藏 動畫 sid 100/);
    const streamFavs = await server.call("noy_list_favorites", { class: "stream" });
    assert.equal(streamFavs.isError, false, streamFavs.text);
    assert.match(streamFavs.text, /學生會也有洞/);
    const off = await server.call("noy_toggle_stream_favorite", { sid: 100 });
    assert.match(off.text, /已取消收藏 動畫 sid 100/);

    site.state.streamAccess = false;
    try {
      const denied = await server.call("noy_list_streams");
      assert.equal(denied.isError, false, denied.text);
      assert.match(denied.text, /没有流媒体观看权限/);
      const deniedInfo = await server.call("noy_stream_detail", { sid: 100 });
      assert.match(deniedInfo.text, /没有流媒体观看权限/);
    } finally {
      site.state.streamAccess = true;
    }
  });

  it("noy_list_push / noy_mark_push_read", async () => {
    const all = await server.call("noy_list_push", { kind: "all" });
    assert.equal(all.isError, false, all.text);
    assert.match(all.text, /Bid 66377/);
    const unread = await server.call("noy_list_push", { kind: "unread" });
    assert.match(unread.text, /Bid 66377/);
    const marked = await server.call("noy_mark_push_read", { comic_id: 66377 });
    assert.equal(marked.isError, false, marked.text);
    const unreadAfter = await server.call("noy_list_push", { kind: "unread" });
    assert.match(unreadAfter.text, /没有推送/);
  });

  it("noy_reading_progress / noy_sync_reading / 历史列表与清空", async () => {
    const none = await server.call("noy_reading_progress", { bid: 66377 });
    assert.equal(none.isError, false, none.text);
    assert.match(none.text, /has_data=false/);

    const synced = await server.call("noy_sync_reading", { bid: 66377, chapter_id: 2 });
    assert.equal(synced.isError, false, synced.text);
    assert.match(synced.text, /已同步阅读进度/);
    const now = await server.call("noy_reading_progress", { bid: 66377 });
    assert.match(now.text, /chapter_id=2/);
    const syncCall = site.state.calls.filter((c) => c.path === "/api/v4/sync/reading").at(-1);
    assert.equal(formOf(syncCall).chapter_id, "2");

    site.state.history = [{ Bid: 66377, Bookname: "历史漫画", Author: "作者", Views: 1, Favorites: 2, Adult: 0, Status: 0 }];
    const hist = await server.call("noy_list_history", { start: 0 });
    assert.equal(hist.isError, false, hist.text);
    assert.match(hist.text, /历史漫画/);
    const blockedClear = await server.call("noy_clear_history", { confirm: false });
    assert.match(blockedClear.text, /未执行/);
    assert.equal(site.state.history.length, 1);
    const cleared = await server.call("noy_clear_history", { confirm: true });
    assert.equal(cleared.isError, false, cleared.text);
    assert.match(cleared.text, /已清空浏览历史/);
    assert.equal(site.state.history.length, 0);
  });

  it("积分流水与积分商店：列表、确认门、购买、余额不足、not_found", async () => {
    const records = await server.call("noy_list_point_records", { page: 1 });
    assert.equal(records.isError, false, records.text);
    assert.match(records.text, /\+1\.00 · Sign In/);
    assert.match(records.text, /-0\.50 · Store Buy/);

    site.state.integral = 100;
    const store = await server.call("noy_list_store_items", { page: 1 });
    assert.equal(store.isError, false, store.text);
    assert.match(store.text, /Noy 流媒體/);
    assert.match(store.text, /价格 15\.00 积分/);
    assert.match(store.text, /剩余 10/);
    assert.doesNotMatch(store.text, /12345/, "不应暴露账号 uid");

    const beforeCalls = site.state.calls.filter((c) => c.path === "/api/v3/buy_store").length;
    const blocked = await server.call("noy_buy_store_item", { id: 1, confirm: false });
    assert.equal(blocked.isError, false, blocked.text);
    assert.match(blocked.text, /未购买/);
    assert.match(blocked.text, /15\.00 积分/);
    assert.equal(site.state.calls.filter((c) => c.path === "/api/v3/buy_store").length, beforeCalls);
    assert.equal(site.state.integral, 100);

    const bought = await server.call("noy_buy_store_item", { id: 1, confirm: true });
    assert.equal(bought.isError, false, bought.text);
    assert.match(bought.text, /已购买商品 #1/);
    assert.equal(site.state.integral, 85);
    assert.ok(site.state.storeTime["1"] > 0);
    const storeAfter = await server.call("noy_list_store_items");
    assert.match(storeAfter.text, /已拥有流媒体权限/);

    site.state.integral = 5;
    const poor = await server.call("noy_buy_store_item", { id: 1, confirm: true });
    assert.equal(poor.isError, false, poor.text);
    assert.match(poor.text, /积分不足/);
    assert.equal(site.state.integral, 5);

    const missing = await server.call("noy_buy_store_item", { id: 999, confirm: true });
    assert.equal(missing.isError, false, missing.text);
    assert.match(missing.text, /不存在/);
    site.state.integral = 100;
  });

  it("帖子列表与详情不再显示有效期 / 90 天 / 过期提示", async () => {
    const list = await server.call("noy_list_posts");
    assert.equal(list.isError, false, list.text);
    assert.doesNotMatch(list.text, /有效期|展示期|90 ?天|过期/);
    const read = await server.call("noy_read_post", { post_id: 78930 });
    assert.equal(read.isError, false, read.text);
    assert.doesNotMatch(read.text, /有效期|展示期|90 ?天|过期/);
  });

  it("noy_download_image：下载后自动清理 7 天前的过期缓存", async () => {
    const cacheDir = join(workDir, "images");
    await mkdir(cacheDir, { recursive: true });
    const oldFile = join(cacheDir, "old.webp");
    const freshFile = join(cacheDir, "fresh.webp");
    await writeFile(oldFile, "old");
    await writeFile(freshFile, "fresh");
    const oldDate = new Date(Date.now() - 8 * 86_400_000);
    await utimes(oldFile, oldDate, oldDate);

    const res = await server.call("noy_download_image", { source: "image/a.webp" });
    assert.equal(res.isError, false, res.text);
    assert.match(res.text, /已清理 1 个超过 7 天的过期缓存/);
    await assert.rejects(stat(oldFile), { code: "ENOENT" });
    assert.ok((await stat(freshFile)).isFile(), "未过期文件应保留");
    const match = res.text.match(/本地路径：(.+)/);
    assert.ok(match, res.text);
    assert.ok((await stat(match[1].trim())).isFile(), "刚下载的新文件应保留");
  });

  it("新写操作也落审计日志，且不含 cookie", async () => {
    const audit = await readFile(auditPath, "utf8");
    for (const tool of ["noy_favorite_book", "noy_move_favorites", "noy_remove_favorites", "noy_sync_reading", "noy_buy_store_item", "noy_toggle_stream_favorite", "noy_mark_push_read"]) {
      assert.ok(audit.includes(`"tool":"${tool}"`), `缺少审计：${tool}`);
    }
    assert.ok(!audit.includes("test-session"), "审计不能包含会话 cookie");
  });
});
