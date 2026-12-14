import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadConfig } from "../dist/config.js";
import { applyStoredSession, clearStoredSession, readStoredSession, refreshStoredSession, writeStoredSession } from "../dist/session.js";

describe("本地会话文件", () => {
  let dir;
  let file;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "noyacg-session-"));
    file = join(dir, "session.json");
  });

  after(() => rm(dir, { recursive: true, force: true }));

  it("写入后能读回，且权限是 0600", async () => {
    const cfg = loadConfig({ NOY_SESSION_FILE: file });
    const path = await writeStoredSession(
      { cookie: "abc".repeat(40), uid: 12345, username: "tester", savedAt: new Date().toISOString(), source: "browser:chrome" },
      cfg,
    );
    assert.equal(path, file);

    const stored = await readStoredSession(cfg);
    assert.equal(stored.uid, 12345);
    assert.equal(stored.username, "tester");
    assert.equal(stored.cookie.length, 120);

    if (process.platform !== "win32") {
      const mode = (await stat(file)).mode & 0o777;
      assert.equal(mode, 0o600, "会话文件必须是 0600");
    }

    const raw = await readFile(file, "utf8");
    assert.match(raw, /"username": "tester"/);
  });

  it("会话文件损坏时当作未登录，而不是崩溃", async () => {
    const cfg = loadConfig({ NOY_SESSION_FILE: join(dir, "broken.json") });
    await writeFileSafe(cfg.sessionFile, "{ not json");
    assert.equal(await readStoredSession(cfg), null);
  });

  it("applyStoredSession：环境变量优先于文件", async () => {
    const cfg = loadConfig({ NOY_SESSION: "from-env", NOY_SESSION_FILE: file, NOY_AUDIT_LOG: "" });
    const source = await applyStoredSession(cfg);
    assert.equal(source, "env");
    assert.equal(cfg.session, "from-env");
    assert.equal(cfg.sessionSource, "env");
  });

  it("applyStoredSession：没有环境变量时读文件", async () => {
    const cfg = loadConfig({ NOY_SESSION_FILE: file, NOY_AUDIT_LOG: "" });
    const source = await applyStoredSession(cfg);
    assert.equal(source, "file");
    assert.equal(cfg.session, "abc".repeat(40));
    assert.equal(cfg.sessionMeta?.username, "tester");
  });

  it("applyStoredSession：都没有则返回 null", async () => {
    const cfg = loadConfig({ NOY_SESSION_FILE: join(dir, "missing.json"), NOY_AUDIT_LOG: "" });
    assert.equal(await applyStoredSession(cfg), null);
    assert.equal(cfg.session, null);
  });

  it("clearStoredSession 删除文件后可重复调用", async () => {
    const cfg = loadConfig({ NOY_SESSION_FILE: file });
    assert.equal(await clearStoredSession(cfg), true);
    assert.equal(await clearStoredSession(cfg), false);
    assert.equal(await readStoredSession(cfg), null);
  });
});

describe("会话热刷新", () => {
  let dir;
  let file;
  const cookieA = "a".repeat(60);
  const cookieB = "b".repeat(80);
  const writeSession = (cookie, extra = {}) =>
    writeFile(
      file,
      JSON.stringify({ cookie, uid: 1, username: "tester", savedAt: "2026-12-14T00:00:00.000Z", ...extra }),
      "utf8",
    );

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "noyacg-refresh-"));
    file = join(dir, "session.json");
  });

  after(() => rm(dir, { recursive: true, force: true }));

  it("会话文件被其他进程更新后自动重读，无需重启", async () => {
    await writeSession(cookieA, { username: "old" });
    const cfg = loadConfig({ NOY_SESSION_FILE: file, NOY_AUDIT_LOG: "" });
    assert.equal(await applyStoredSession(cfg), "file");
    assert.equal(cfg.session, cookieA);
    assert.equal(await refreshStoredSession(cfg), false);

    await writeSession(cookieB, { username: "new" });
    assert.equal(await refreshStoredSession(cfg), true);
    assert.equal(cfg.session, cookieB);
    assert.equal(cfg.sessionSource, "file");
    assert.equal(cfg.sessionMeta.username, "new");
    assert.equal(await refreshStoredSession(cfg), false);
  });

  it("文件损坏或尚在写入时保留旧会话，恢复后继续刷新", async () => {
    await writeSession(cookieA, { username: "old" });
    const cfg = loadConfig({ NOY_SESSION_FILE: file, NOY_AUDIT_LOG: "" });
    assert.equal(await applyStoredSession(cfg), "file");

    await writeFile(file, "{ not json", "utf8");
    assert.equal(await refreshStoredSession(cfg), false);
    assert.equal(cfg.session, cookieA);

    await writeSession(cookieB, { username: "new" });
    assert.equal(await refreshStoredSession(cfg), true);
    assert.equal(cfg.session, cookieB);
  });

  it("文件被删除后清空文件来源的登录态", async () => {
    await writeSession(cookieA);
    const cfg = loadConfig({ NOY_SESSION_FILE: file, NOY_AUDIT_LOG: "" });
    assert.equal(await applyStoredSession(cfg), "file");

    await rm(file, { force: true });
    assert.equal(await refreshStoredSession(cfg), true);
    assert.equal(cfg.session, null);
    assert.equal(cfg.sessionSource, null);
    assert.equal(cfg.sessionMeta, undefined);
    assert.equal(await refreshStoredSession(cfg), false);
  });

  it("环境变量 NOY_SESSION 优先，不被会话文件覆盖", async () => {
    await writeSession(cookieA);
    const cfg = loadConfig({ NOY_SESSION: "from-env", NOY_SESSION_FILE: file, NOY_AUDIT_LOG: "" });
    assert.equal(await applyStoredSession(cfg), "env");

    await writeSession(cookieB);
    assert.equal(await refreshStoredSession(cfg), false);
    assert.equal(cfg.session, "from-env");
    assert.equal(cfg.sessionSource, "env");
  });

  it("账号密码登录（仅内存）不被会话文件覆盖", async () => {
    await writeSession(cookieA);
    const cfg = loadConfig({ NOY_SESSION_FILE: file, NOY_AUDIT_LOG: "" });
    cfg.session = cookieB;
    cfg.sessionSource = "login";

    await writeSession(cookieA);
    assert.equal(await refreshStoredSession(cfg), false);
    assert.equal(cfg.session, cookieB);
    assert.equal(cfg.sessionSource, "login");
  });
});

async function writeFileSafe(path, content) {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, content, "utf8");
}
