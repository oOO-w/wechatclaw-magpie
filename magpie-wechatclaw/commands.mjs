// 命令解析与白名单执行引擎 — magpie <-> WeChatClaw
// 零运行时依赖；同时兼容 Bun 与 Node 18+。
// 设计原则：默认拒绝，只用 argv 数组调用 magpie（绝不经过 shell）。

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONFIG_DIR = join(homedir(), ".config", "magpie");
export const EVENTS_FILE = join(CONFIG_DIR, "wechatclaw-events.jsonl");
export const DEFAULT_PORT = 18099;

const SAFE_TOKEN = /^[A-Za-z0-9_./@:+=-]+$/;
const SAFE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_ARGS = 5;
const DEFAULT_MAGPIE = join(homedir(), ".local", "bin", "magpie");

// magpie 识别的 agent 键（白名单，防止把 magpie 子命令当作 agent 透传）
const KNOWN_AGENTS = new Set([
  "opencode", "codex", "claude", "claude-code", "gemini", "kimi", "cursor", "qoder",
  "dsh", "deepseek-harness", "openclaw", "workbuddy", "codebuddy", "obsidian",
  "vscode", "pi", "goose", "cline", "roo", "trae", "windsurf", "zcode", "factory",
  "droid", "iflow", "kiro", "qwen", "antigravity", "agy", "omp", "copilot",
  "minimax", "mistral", "muse", "penguin", "snowcfg", "trae-cn", "vibe", "warp",
  "amp", "charm", "crush", "kilo", "kilocode",
]);

const HELP = [
  "WeChatClaw → magpie 命令速查",
  "  /magpie help              本帮助",
  "  /magpie ls                列出检测到的 agent 与当前模型",
  "  /magpie status            网关状态",
  "  /magpie models [agent]    可选模型",
  "  /magpie profiles          配置快照列表",
  "  /magpie providers         供应商与 key",
  "  /magpie quota             额度概览",
  "  /magpie save <名称>       保存当前所有 agent 设置为快照",
  "  /magpie use <名称>        应用一个快照",
  "  /magpie <agent> <模型>    给某个 agent 切模型",
  "  /magpie <agent> effort high   设字段（effort 等）",
  "  /magpie <agent> disconnect|default  断开或重置",
  "  /magpie wechatclaw        桥接状态与已配置目标",
  "  /magpie events            最近的订阅登录状态通知",
  "示例: /magpie dsh deepseek/deepseek-v4-pro",
  "说明: 这些命令在微信里以 /magpie <命令> 发送；切到 /help 查看全部微信命令。",
].join("\n");

export function helpText() {
  return HELP;
}

export function magpieBin(options = {}) {
  const bin = options.magpieBin || process.env.MAGPIE_BIN || DEFAULT_MAGPIE;
  return existsSync(bin) ? bin : "magpie";
}

function validToken(t) {
  return typeof t === "string" && t.length > 0 && t.length <= 160 && SAFE_TOKEN.test(t) && !t.startsWith("-");
}

function validName(t) {
  return typeof t === "string" && SAFE_NAME.test(t);
}

export function parseCommand(text) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  // 兼容用户写成 /magpie /ls 或 /magpie magpie ls
  const stripped = raw.replace(/^\/+/, "");
  return stripped.split(/\s+/).filter(Boolean);
}

/**
 * 把微信消息翻译成 magpie 的 argv。
 * 返回 { ok, argv, special?, error? }
 */
export function planCommand(text) {
  const tokens = parseCommand(text);
  if (!tokens.length) return { ok: true, special: "help" };
  if (tokens.length > MAX_ARGS + 1) return { ok: false, error: `参数过多（最多 ${MAX_ARGS} 个）` };

  let t = tokens.slice();
  while (t[0]?.toLowerCase() === "magpie") t = t.slice(1);
  if (!t.length) return { ok: true, special: "help" };

  const head = t[0].toLowerCase();
  const rest = t.slice(1);

  if (["help", "?", "h"].includes(head)) return { ok: true, special: "help" };
  if (head === "wechatclaw") return { ok: true, special: "wechatclaw" };
  if (head === "events") return { ok: true, special: "events" };

  // 只读查询
  if (["ls", "status", "profiles", "providers", "presets", "quota", "groups", "artifacts"].includes(head)) {
    if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--json")) {
      return { ok: false, error: `/magpie ${head} 不接受这些参数` };
    }
    return { ok: true, argv: [head, ...rest] };
  }
  if (head === "models" || head === "visible") {
    if (rest.length > 1 || (rest.length && !validToken(rest[0]))) {
      return { ok: false, error: `参数不合法: ${t.join(" ")}` };
    }
    return { ok: true, argv: [head, ...rest] };
  }
  if (head === "accounts") {
    // 只放行查询，禁止 switch / add / import / export / signin / checkin 等
    if (rest.length > 1 || (rest.length && !validToken(rest[0]) && rest[0] !== "--json")) {
      return { ok: false, error: "为安全起见只放行 accounts 的只读查询" };
    }
    return { ok: true, argv: ["accounts", ...rest] };
  }
  if (head === "plugin") {
    if (rest.length && !(rest.length === 1 && rest[0] === "list")) {
      return { ok: false, error: "为安全起见只放行 plugin list" };
    }
    return { ok: true, argv: ["plugin", "list"] };
  }
  if (head === "library") {
    if (rest.length && !(rest.length === 1 && rest[0] === "check")) {
      return { ok: false, error: "为安全起见只放行 library 与 library check" };
    }
    return { ok: true, argv: ["library", ...rest] };
  }

  // 配置快照
  if (["use", "save", "rm", "rename"].includes(head)) {
    const n = head === "rename" ? 2 : 1;
    if (rest.length !== n || !rest.every(validName)) {
      return { ok: false, error: `用法: /magpie ${head} <${n === 2 ? "旧名> <新名" : "名称"}>` };
    }
    return { ok: true, argv: [head, ...rest] };
  }

  // 其余第一参数必须是已知 agent 名：magpie <agent> <model|field> [value]
  if (!KNOWN_AGENTS.has(t[0].toLowerCase()) || !rest.length || rest.length > 3) {
    return { ok: false, error: `无法识别的命令 /${t[0]}。发送 /magpie help 查看支持的操作` };
  }
  if (!rest.every(validToken)) {
    return { ok: false, error: "参数含不允许的字符" };
  }
  if (["disconnect", "default"].includes(rest[0].toLowerCase())) {
    if (rest.length !== 1) return { ok: false, error: `/magpie ${t[0]} ${rest[0]} 不接受额外参数` };
    return { ok: true, argv: [t[0], rest[0].toLowerCase()] };
  }
  if (rest[0].toLowerCase() === "fast") {
    if (rest.length < 2 || rest.length > 3) return { ok: false, error: `用法: /magpie ${t[0]} fast <provider/model> [on|off|ultra]` };
    if (rest.length === 3 && !["on", "off", "ultra"].includes(rest[2].toLowerCase())) {
      return { ok: false, error: "fast 档位只能是 on / off / ultra" };
    }
    return { ok: true, argv: [t[0], "fast", ...rest.slice(1)] };
  }
  return { ok: true, argv: t };
}

export function runMagpie(argv, options = {}) {
  return new Promise((resolve) => {
    const bin = magpieBin(options);
    const timeout = options.timeoutMs || 90_000;
    let child;
    try {
      child = spawn(bin, argv, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...(options.env || {}) },
        windowsHide: true,
      });
    } catch (e) {
      resolve({ ok: false, out: "", err: `启动 magpie 失败: ${e.message}` });
      return;
    }
    let out = "";
    let err = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill("SIGKILL"); } catch {}
      resolve({ ok: false, out, err: `magpie 执行超时（${timeout / 1000}s）` });
    }, timeout);
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, out, err: `启动 magpie 失败: ${e.message}` });
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const text = (out || err).trim();
      resolve({ ok: code === 0, out: text, err: err.trim(), code });
    });
  });
}

export function readEvents(limit = 12) {
  try {
    const lines = readFileSync(EVENTS_FILE, "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-limit).reverse().map((l) => {
      try { return JSON.parse(l); } catch { return { raw: l }; }
    });
  } catch {
    return [];
  }
}

export function recordEvent(event) {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    appendFileSync(EVENTS_FILE, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 });
  } catch {}
}

export function formatWeChatClawStatus(options = {}) {
  const lines = [
    "WeChatClaw ↔ magpie 桥接状态",
    `  magpie CLI: ${magpieBin(options)}`,
    `  网关: ${options.gateway || "http://127.0.0.1:3425"}`,
    "  微信通道: 官方 ClawBot (插件内长轮询)",
  ];
  try {
    const cfg = JSON.parse(readFileSync(join(CONFIG_DIR, "wechatclaw.json"), "utf8"));
    const stFile = cfg.stateFile || join(CONFIG_DIR, "wechatclaw-state.json");
    const st = existsSync(stFile) ? JSON.parse(readFileSync(stFile, "utf8")) : {};
    lines.push(`  微信绑定: ${st.bot_token ? "已绑定" : "未绑定（运行 node bin.mjs login）"}`);
    lines.push(`  自动别名: ${cfg.autoAliases === false ? "关" : "开"}  显式别名: ${Object.keys(cfg.aliases || {}).length} 个`);
    lines.push(`  全局默认别名: ${cfg.defaultAlias || "(未设置)"}`);
  } catch (e) {
    lines.push(`  配置读取失败: ${e.message}`);
  }
  return lines.join("\n");
}

/**
 * 执行一条来自 WeChatClaw 的 magpie 管理命令，返回给微信的纯文本。
 */
export async function executeCommand(text, options = {}) {
  const plan = planCommand(text);
  if (!plan.ok) return `❌ ${plan.error}`;
  if (plan.special === "help") return helpText();
  if (plan.special === "wechatclaw") return formatWeChatClawStatus(options);
  if (plan.special === "events") {
    const events = readEvents();
    if (!events.length) return "暂无订阅登录状态通知。";
    return "最近订阅状态通知:\n" + events.map((e) => `  ${e.at} ${e.provider || ""} ${e.account || ""} ${e.state || ""}`).join("\n");
  }
  const res = await runMagpie(plan.argv, options);
  const body = res.out || res.err || "(无输出)";
  const clipped = body.length > 3200 ? body.slice(0, 3200) + "\n…（已截断）" : body;
  return res.ok ? clipped : `❌ magpie ${plan.argv.join(" ")} 失败:\n${clipped}`;
}
