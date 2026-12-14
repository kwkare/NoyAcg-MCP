import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { NoyClient } from "../dist/client.js";
import { loadConfig } from "../dist/config.js";
import { NoyAuthError } from "../dist/errors.js";
import { applyStoredSession } from "../dist/session.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const okUser = () =>
  new Response(JSON.stringify({ status: "ok", userinfo: { Uid: 2, Username: "new" } }), { status: 200 });
const loginRequired = () => new Response(JSON.stringify({ status: "login" }), { status: 200 });

describe("客户端会话热刷新", () => {
  let dir;
  let file;
  const cookieOld = "old-".padEnd(64, "x");
  const cookieNew = "new-".padEnd(84, "y");
  const writeSession = (cookie, username = "new") =>
    writeFile(
      file,
      JSON.stringify({ cookie, uid: 2, username, savedAt: "2026-12-14T00:00:00.000Z" }),
      "utf8",
    );

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "noyacg-client-refresh-"));
    file = join(dir, "session.json");
  });

  after(() => rm(dir, { recursive: true, force: true }));

  async function makeClient() {
    const cfg = loadConfig({
      NOY_SESSION_FILE: file,
      NOY_BASE_URL: "http://example.test",
      NOY_BUCKET_URL: "http://example.test",
      NOY_AUDIT_LOG: "",
    });
    await applyStoredSession(cfg);
    return { cfg, client: new NoyClient(cfg) };
  }

  it("请求前自动使用其他进程写入的新 cookie", async () => {
    await writeSession(cookieOld, "old");
    const { cfg, client } = await makeClient();
    assert.equal(cfg.session, cookieOld);

    await writeSession(cookieNew, "new");
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push(init.headers.cookie);
      return okUser();
    };

    await client.userinfo();
    assert.deepEqual(seen, [`NOY_SESSION=${cookieNew}`]);
    assert.equal(cfg.session, cookieNew);
    assert.equal(cfg.sessionMeta.username, "new");
  });

  it("收到 status=login 时若会话文件已更新，自动用新 cookie 重试一次", async () => {
    await writeSession(cookieOld, "old");
    const { cfg, client } = await makeClient();
    assert.equal(cfg.session, cookieOld);

    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls += 1;
      if (calls === 1) {
        assert.equal(init.headers.cookie, `NOY_SESSION=${cookieOld}`);
        // 模拟第一个请求失败期间，用户在另一个进程重新登录
        await writeSession(cookieNew, "new");
        return loginRequired();
      }
      assert.equal(init.headers.cookie, `NOY_SESSION=${cookieNew}`);
      return okUser();
    };

    const payload = await client.userinfo();
    assert.equal(payload.status, "ok");
    assert.equal(calls, 2);
    assert.equal(cfg.session, cookieNew);
  });

  it("写操作遇到 login 且 cookie 已更新时同样自动重试", async () => {
    await writeSession(cookieOld, "old");
    const { client } = await makeClient();

    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls += 1;
      if (calls === 1) {
        await writeSession(cookieNew, "new");
        return loginRequired();
      }
      assert.equal(init.headers.cookie, `NOY_SESSION=${cookieNew}`);
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    };

    await client.like(123);
    assert.equal(calls, 2);
  });

  it("会话文件没有变化时 login 不重试，直接抛 NoyAuthError", async () => {
    await writeSession(cookieOld, "old");
    const { client } = await makeClient();

    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return loginRequired();
    };

    await assert.rejects(() => client.userinfo(), (err) => err instanceof NoyAuthError);
    assert.equal(calls, 1);
  });

  it("NOY_SESSION 环境变量优先，不被热刷新覆盖", async () => {
    await writeSession(cookieNew, "new");
    const cfg = loadConfig({
      NOY_SESSION: "env-cookie",
      NOY_SESSION_FILE: file,
      NOY_BASE_URL: "http://example.test",
      NOY_AUDIT_LOG: "",
    });
    assert.equal(await applyStoredSession(cfg), "env");

    let seen;
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls += 1;
      seen = init.headers.cookie;
      return loginRequired();
    };

    await assert.rejects(() => new NoyClient(cfg).userinfo(), (err) => err instanceof NoyAuthError);
    assert.equal(seen, "NOY_SESSION=env-cookie");
    assert.equal(cfg.session, "env-cookie");
    assert.equal(calls, 1);
  });
});
