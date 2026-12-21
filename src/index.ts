#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { NoyClient } from "./client.js";
import { registerReadTools, type ToolContext } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";
import { registerResources } from "./resources.js";
import { registerPrompts } from "./prompts.js";
import { registerAuthTools } from "./tools/auth.js";
import { applyStoredSession } from "./session.js";
import { pruneImageCache } from "./image-cache.js";
import { runCli } from "./cli.js";
import { VERSION } from "./version.js";

const INSTRUCTIONS = [
  "NoyAcg（noymanga.com）漫画社区 MCP。",
  "",
  "鉴权：工具有两种取 Cookie 的方式——① MCP 配置里的环境变量 NOY_SESSION；② 本地会话文件（noy_browser_login 工具或 `noyacg-mcp login` 写入）。",
  "  返回「需要登录」时：优先调 noy_browser_login(action=open) 让用户在弹出的窗口里登录，再 action=wait 自动保存，无需重启。",
  "  /api/logout 会立即吊销旧 cookie。",
  "",
  "分级：内容分「全年龄」与「R18」两套互斥内容池，工具参数 adult 默认 false。注意 /api/home 服务端默认是 R18，本服务会显式传 false。",
  "",
  "写操作会直接生效；删除帖子/评论、批量删收藏、清空历史、删除收藏分类和购买积分商店物品需要显式 confirm=true。",
  "  购买商店物品会真实扣积分（price 单位是 1/100 积分）；未确认前工具会先回显价格。",
  "  点赞 / 徽章 / 動畫收藏是开关式；写操作提交后回读失败时应先检查站点，避免重复执行。",
  "  成功提交后尽力写入审计日志（默认 ~/.noyacg-mcp/audit.jsonl）。",
  "  收藏、阅读进度、积分流水、积分商店、搜索、分类、榜单与動畫都有对应工具；流媒体需要先兑换权限。",
  "",
  "数据习惯：正文里的 [noygirl:yeah] 是表情包代码（见 noy://stickers），NID123 是书籍引用；",
  "  列表分页用 `over` 判断是否到底，不要用 `len`（近似总数且会浮动）；置顶帖只出现在第 1 页。",
].join("\n");

async function main(): Promise<void> {
  const cfg = loadConfig();
  const sessionSource = await applyStoredSession(cfg);
  if (cfg.imageCacheMaxAgeDays > 0) {
    const pruned = await pruneImageCache(cfg.imageCacheDir, cfg.imageCacheMaxAgeDays * 86_400_000).catch(() => null);
    if (pruned && (pruned.removed > 0 || pruned.failed > 0)) {
      console.error(
        `[noyacg-mcp] 图片缓存清理：删除 ${pruned.removed} 个超过 ${cfg.imageCacheMaxAgeDays} 天的文件` +
          (pruned.failed ? `，失败 ${pruned.failed} 个` : ""),
      );
    }
  }
  const client = new NoyClient(cfg);
  const ctx: ToolContext = { client, cfg };

  const server = new McpServer(
    { name: "noyacg-mcp", version: VERSION },
    { instructions: INSTRUCTIONS },
  );

  registerReadTools(server, ctx);
  if (!cfg.readonly) registerWriteTools(server, ctx);
  registerAuthTools(server, ctx);
  registerResources(server, ctx);
  registerPrompts(server);

  await server.connect(new StdioServerTransport());

  // stdout 是 JSON-RPC 通道，日志一律走 stderr
  console.error(
    `[noyacg-mcp ${VERSION}] ready · session=${cfg.session ? sessionSource ?? "yes" : "no"} · adult=${cfg.defaultAdult} · ` +
      `readonly=${cfg.readonly} · browserLogin=${cfg.browserLoginEnabled} · audit=${cfg.auditLog ?? "off"} · base=${cfg.baseUrl}`,
  );
  if (!cfg.session) {
    console.error(
      "[noyacg-mcp] 还没有登录：让 agent 调用 noy_browser_login（会弹浏览器窗口），" +
        "或在本项目执行 `noyacg-mcp login`。",
    );
  }
}

const subcommand = process.argv[2];
if (subcommand && ["login", "logout", "status", "help", "--help", "-h"].includes(subcommand)) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[noyacg-mcp] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
} else {
  main().catch((err) => {
    console.error(`[noyacg-mcp] 启动失败：${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  });
}
