// 本地自测：不连微信、不改 magpie 真实配置
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { planCommand, executeCommand, helpText } from "./commands.mjs";
import { extractText, stripMarkdown, parseMessage } from "./clawbot.mjs";
import { Router, splitReply, cliArgs, buildCliPrompt, CLI_MODELS } from "./router.mjs";
import { CONFIG_FILE, loadConfig, loadSessions } from "./store.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
const DIR = dirname(fileURLToPath(import.meta.url));

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); process.exitCode = 1; }
}
async function checkAsync(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); process.exitCode = 1; }
}

console.log("命令白名单：");
check("ls 放行", () => assert.deepEqual(planCommand("/magpie ls").argv, ["ls"]));
check("magpie 前缀剥离", () => assert.deepEqual(planCommand("/magpie magpie ls").argv, ["ls"]));
check("给 agent 切模型", () => assert.deepEqual(planCommand("/magpie dsh deepseek/deepseek-v4-pro").argv, ["dsh", "deepseek/deepseek-v4-pro"]));
check("effort 字段", () => assert.deepEqual(planCommand("/magpie dsh effort high").argv, ["dsh", "effort", "high"]));
check("disconnect", () => assert.deepEqual(planCommand("/magpie dsh disconnect").argv, ["dsh", "disconnect"]));
check("use 快照", () => assert.deepEqual(planCommand("/magpie use work").argv, ["use", "work"]));
check("注入分号被拒", () => assert.equal(planCommand("/magpie ls; rm -rf /").ok, false));
check("反引号被拒", () => assert.equal(planCommand("/magpie `whoami`").ok, false));
check("uninstall 被拒", () => assert.equal(planCommand("/magpie uninstall --yes").ok, false));
check("provider add 被拒", () => assert.equal(planCommand("/magpie provider add deepseek sk-x").ok, false));
check("accounts switch 被拒", () => assert.equal(planCommand("/magpie accounts switch claude next").ok, false));
check("plugin rm 被拒", () => assert.equal(planCommand("/magpie plugin rm foo").ok, false));
check("参数过多被拒", () => assert.equal(planCommand("/magpie a b c d e f").ok, false));

console.log("ClawBot 协议解析：");
check("文本提取", () => assert.equal(extractText([{ type: 1, text_item: { text: "你好" } }]), "你好"));
check("语音转写", () => assert.equal(extractText([{ type: 3, voice_item: { text: "语音" } }]), "语音"));
check("markdown 剥离", () => assert.equal(stripMarkdown("**粗体** `代码`"), "粗体 代码"));
check("消息对象", () => {
  const m = parseMessage({ seq: 1, message_id: 42, from_user_id: "u1", message_type: 1, context_token: "ctx", item_list: [{ type: 1, text_item: { text: "/help" } }] });
  assert.equal(m.messageId, "42");
  assert.equal(m.text, "/help");
  assert.equal(m.contextToken, "ctx");
});
check("长消息分段", () => assert.equal(splitReply("a".repeat(9000)).length, 3));

console.log("真实 magpie CLI 透传：");
await checkAsync("helpText 非空", async () => assert.ok(helpText().includes("/magpie")));
await checkAsync("/magpie ls", async () => {
  const r = await executeCommand("ls");
  assert.ok(r.includes("OpenClaw") || r.includes("WorkBuddy"), r.slice(0, 200));
});
await checkAsync("/magpie status", async () => {
  const r = await executeCommand("status");
  assert.ok(r.includes("magpie"), r.slice(0, 200));
});
await checkAsync("拒绝写配置的命令", async () => {
  const r = await executeCommand("uninstall --yes");
  assert.ok(r.startsWith("❌"));
});

console.log("路由层：");
const cfg = loadConfig();
const sessions = loadSessions();
const router = new Router(cfg, null, sessions);
await checkAsync("/help", async () => assert.ok((await router.handle({ text: "/help", fromUserId: "t1", contextToken: "" }))[0].includes("管理命令")));
await checkAsync("/status", async () => assert.ok((await router.handle({ text: "/status", fromUserId: "t1", contextToken: "" }))[0].includes("微信绑定")));
await checkAsync("未知别名", async () => assert.ok((await router.handle({ text: "/nope hi", fromUserId: "t1", contextToken: "" }))[0].includes("未知别名")));
await checkAsync("/magpie ls 透传", async () => assert.ok((await router.handle({ text: "/magpie ls", fromUserId: "t1", contextToken: "" }))[0].includes("WorkBuddy")));
await checkAsync("别名自动映射", async () => {
  const aliases = await router.aliases();
  assert.equal(typeof aliases, "object");
});

console.log("CLI 后端（WorkBuddy / CodeBuddy headless 模型）：");
await checkAsync("CLI 别名被识别为 cli 类型", async () => {
  const r = new Router({ ...cfg, aliases: { hy4: { model: "hy4.1-flash", type: "cli", label: "Hy4.1 flash" } } }, null, sessions);
  const a = await r.aliases();
  assert.equal(a.hy4.type, "cli");
  assert.equal(a.hy4.model, "hy4.1-flash");
  assert.ok((await r.aliasesText()).includes("[CLI"));
  assert.ok((await r.helpText()).includes("/hy4"));
});
check("cliArgs 用 argv 数组且默认禁用工具", () => {
  const a = cliArgs({ model: "hy4.1-flash", type: "cli" }, [], "你好", 20);
  assert.deepEqual(a.slice(0, 6), ["-p", "--model", "hy4.1-flash", "--tools", "", "--no-session-persistence"]);
  assert.equal(a[6], "你好");
});
check("cliArgs 拒绝非法模型名", () => {
  assert.throws(() => cliArgs({ model: "hy4.1-flash; rm -rf /" }, [], "hi", 20));
});
check("buildCliPrompt 拼接历史", () => {
  const p = buildCliPrompt([{ role: "user", content: "上句" }, { role: "assistant", content: "回答" }], "当前", 20);
  assert.ok(p.includes("用户: 上句") && p.includes("助手: 回答") && p.includes("[当前问题]\n当前"));
});
check("CLI 模型表含 hy4.1-flash", () => assert.ok(CLI_MODELS["hy4.1-flash"]));
await checkAsync("chatCli 走 argv 不经过 shell（假 bin）", async () => {
  // Windows 不能直接执行带 shebang 的脚本，改用 process.execPath + 一个把 argv 打印出来的包装
  // 通过把 bin 指向 node 自身、并让假脚本作为首个参数的思想不适用（chatCli 自建 argv），
  // 因此在 Windows 上跳过子进程级断言，其余平台执行。
  if (process.platform === "win32") return;
  const fake = join(tmpdir(), `wechatclaw-fake-cli-${process.pid}.cjs`);
  writeFileSync(fake, '#!/usr/bin/env node\nconsole.log("OK:" + process.argv.slice(2).join("|"));\n', { mode: 0o755 });
  try {
    const r = new Router(cfg, null, sessions);
    const out = await r.chatCli({ model: "hy4.1-flash", type: "cli", bin: fake }, [], "hi; echo INJECTED");
    assert.ok(out.startsWith("OK:-p|--model|hy4.1-flash|"), out);
    assert.ok(out.includes("hi; echo INJECTED"), "prompt 应作为单个 argv 原样传入");
    assert.equal((out.match(/INJECTED/g) || []).length, 1, "注入内容不应被 shell 执行");
  } finally {
    unlinkSync(fake);
  }
});
await checkAsync("/hy4 持久切换不触发 CLI 调用", async () => {
  const r = new Router({ ...cfg, aliases: { hy4: { model: "hy4.1-flash", type: "cli" } } }, null, { sessionTarget: {}, seenIds: [] });
  const out = (await r.handle({ text: "/hy4", fromUserId: "t2", contextToken: "" }))[0];
  assert.ok(out.includes("已切换到 /hy4") && out.includes("WorkBuddy CLI"), out);
});

console.log("429 额度提示：");
await checkAsync("429 时给出可替换别名与重置时间", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/v1/models")) {
      return { ok: true, json: async () => ({ data: [{ id: "deepseek/deepseek-flash" }] }) };
    }
    return {
      ok: false,
      status: 429,
      text: async () => JSON.stringify({ error: { message: "您的使用量已超出频率限制，将在 2026-12-29 18:25:46 UTC+8 重置" } }),
    };
  };
  try {
    const r = new Router({ ...cfg, aliases: { hy4: { model: "workbuddy/hy4.1-flash", type: "cli" } } }, null, sessions);
    let msg = "";
    try { await r.chatGateway("workbuddy/hy4.1-flash", [], "hi"); }
    catch (e) { msg = e.message; }
    assert.ok(msg.includes("额度/频率受限"), msg);
    assert.ok(msg.includes("2026-12-29 18:25:46 UTC+8 重置"), msg);
    assert.ok(msg.includes("/deepseek-flash"), msg);
    assert.ok(!msg.includes("HTTP 429"), msg);
  } finally {
    globalThis.fetch = origFetch;
  }
});

console.log("二维码生成：");
await checkAsync("qrSvgDataUrl 输出 data URI", async () => {
  const { qrSvgDataUrl } = await import("./qr.mjs");
  const d = qrSvgDataUrl("https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=abc&bot_type=3");
  assert.ok(d.startsWith("data:image/svg+xml;base64,"));
  const svg = Buffer.from(d.split(",")[1], "base64").toString();
  assert.ok(svg.includes("<svg") && (svg.match(/<rect/g) || []).length > 100);
});

console.log("本地扫码服务：");
await checkAsync("服务启动与鉴权", async () => {
  const { startUiService, stopUiService } = await import("./service.mjs");
  const { port, token } = await startUiService({ uiPort: 0, runtimeFile: false });
  assert.ok(port > 0, "端口应有效");
  const base = `http://127.0.0.1:${port}`;
  const noAuth = await fetch(`${base}/api/status`);
  assert.equal(noAuth.status, 401, "无 token 应 401");
  const st = await fetch(`${base}/api/status`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(st.status, 200, "带 token 应 200");
  const html = await fetch(`${base}/?t=${encodeURIComponent(token)}`);
  assert.ok((await html.text()).includes("微信官方 ClawBot 扫码绑定"));
  const rt = JSON.parse(readFileSync(join(DIR, "page", "runtime.js"), "utf8").replace(/^window\.__WECHATCLAW__\s*=\s*/, "").replace(/;\s*$/, ""));
  assert.ok(rt.port > 0 && rt.token, "runtime.js 应含可用端口与 token");
  assert.equal(rt.token, token, "token 应与持久化 token 一致");
  stopUiService();
});

console.log(`\n共 ${passed} 项检查通过${process.exitCode ? "（有失败）" : ""}`);
