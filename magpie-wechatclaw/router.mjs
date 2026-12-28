// 微信消息路由层：/别名 -> magpie 网关模型 或 本机 agent CLI；/magpie -> agent 管理命令

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { homedir } from "node:os";
import { executeCommand } from "./commands.mjs";
import { stripMarkdown } from "./clawbot.mjs";
import { saveSessions, saveConfig } from "./store.mjs";

const CMD_RE = /^\/([A-Za-z0-9_.-]+)\s*([\s\S]*)$/;
const SPLIT_SIZE = 3800;
const SAFE_MODEL = /^[A-Za-z0-9_./@:+=.-]{1,96}$/;
const SAFE_ALIAS = /^[A-Za-z0-9_.-]{1,32}$/;

// 常用的 WorkBuddy / CodeBuddy headless 模型（--model 支持的值），用于 /hy4 等预置别名
export const CLI_MODELS = {
  "hy4.1-flash": "Hy4.1 flash",
  "hy4.1-flash-paid": "Hy4.1 flash (付费)",
  hy4std: "Hy4 std",
  "balanced-model": "均衡",
  "fast-model": "快速",
  "deep-model": "深度",
};

export function findCliBin() {
  if (process.env.WECHATCLAW_CLI_BIN) return process.env.WECHATCLAW_CLI_BIN;
  // Windows 上 spawn 查找不到无扩展名的 .cmd 脚本，需显式补 .cmd/.exe
  if (process.platform === "win32") {
    const dirs = [
      join(homedir(), ".local", "bin"),
      ...(process.env.PATH || "").split(delimiter),
    ];
    for (const ext of [".cmd", ".exe", ".bat"]) {
      for (const d of dirs) {
        const c = join(d, "codebuddy" + ext);
        if (existsSync(c)) return c;
      }
    }
    return "codebuddy.cmd";
  }
  return "codebuddy";
}

export function splitReply(text, size = SPLIT_SIZE) {
  const s = String(text || "");
  const out = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out.length ? out : [""];
}

function cleanCliOutput(text) {
  return String(text || "")
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .split("\n")
    .filter((l) => !/^(fetch config failed|Authentication required)/i.test(l.trim()))
    .join("\n")
    .trim();
}

/// CLI 后端把历史拼进 prompt（headless 进程无状态），避免上下文断裂
export function buildCliPrompt(history, prompt, maxHistory) {
  const lines = [];
  for (const h of history.slice(-(maxHistory || 20))) {
    lines.push(`${h.role === "assistant" ? "助手" : "用户"}: ${h.content}`);
  }
  if (!lines.length) return prompt;
  return `[之前对话]\n${lines.join("\n").slice(0, 8000)}\n\n[当前问题]\n${prompt}`;
}

/// 纯函数：构造 headless CLI 的 argv 数组（不经 shell，便于自测与安全审计）
export function cliArgs(aliasConf, history, prompt, maxHistory) {
  const model = aliasConf?.model || "";
  if (!SAFE_MODEL.test(model)) throw new Error("CLI 模型名不合法");
  return [
    "-p",
    "--model", model,
    "--tools", aliasConf.tools === "default" ? "default" : "",
    "--no-session-persistence",
    buildCliPrompt(history || [], prompt, maxHistory),
  ];
}

export class Router {
  constructor(cfg, client, sessions) {
    this.cfg = cfg;
    this.client = client;
    this.sessions = sessions;
    this.histories = new Map();
    this.modelCache = { at: 0, models: [] };
  }

  _history(user, alias) {
    const key = `${user}\u0000${alias}`;
    if (!this.histories.has(key)) this.histories.set(key, []);
    return this.histories.get(key);
  }

  async availableModels(force = false) {
    if (!force && Date.now() - this.modelCache.at < 30_000) return this.modelCache.models;
    try {
      const res = await fetch(`${this.cfg.gateway}/v1/models`, {
        headers: { Authorization: "Bearer magpie-wechatclaw" },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return this.modelCache.models;
      const d = await res.json();
      this.modelCache = { at: Date.now(), models: (d.data || []).map((m) => m.id).filter(Boolean) };
    } catch {}
    return this.modelCache.models;
  }

  async gatewayHealth() {
    try {
      const res = await fetch(`${this.cfg.gateway}/api/hello`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return { ok: false, info: `HTTP ${res.status}` };
      const d = await res.json();
      return { ok: d.name === "magpie", info: d.version || "ok" };
    } catch (e) {
      return { ok: false, info: e.message };
    }
  }

  slug(model) {
    const base = String(model).split("/").pop() || model;
    return base.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "model";
  }

  /// 显式别名 + 网关可用模型自动别名
  async aliases(force = false) {
    const map = {};
    const models = await this.availableModels(force);
    if (this.cfg.autoAliases !== false) {
      const used = new Set();
      for (const m of models) {
        let s = this.slug(m);
        let n = 2;
        while (used.has(s)) s = `${this.slug(m)}-${n++}`;
        used.add(s);
        map[s] = { model: m, label: "自动" };
      }
      if (models.length) {
        map["default"] = { model: models[0], label: "默认模型" };
        used.add("default");
      }
    }
    for (const [name, val] of Object.entries(this.cfg.aliases || {})) {
      const obj = typeof val === "string" ? { model: val } : (val || {});
      map[name] = {
        model: obj.model || "",
        label: obj.label || "自定义",
        type: obj.type === "cli" ? "cli" : "gateway",
        bin: obj.bin || undefined,
        tools: obj.tools,
      };
    }
    return map;
  }

  /// magpie 网关（OpenAI 兼容）后端
  async chatGateway(model, history, prompt) {
    const msgs = [];
    for (const h of history.slice(-(this.cfg.maxHistory || 20))) {
      msgs.push({ role: h.role, content: h.content });
    }
    msgs.push({ role: "user", content: prompt });
    const res = await fetch(`${this.cfg.gateway}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer magpie-wechatclaw",
      },
      body: JSON.stringify({ model, messages: msgs, stream: false }),
      signal: AbortSignal.timeout((this.cfg.callTimeout || 180) * 1000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      let detail = txt.slice(0, 180);
      try {
        const j = JSON.parse(txt);
        detail = j?.error?.message || detail;
      } catch {}
      if (res.status === 429 || /频率限制|insufficient_quota|rate_limit/i.test(detail)) {
        const reset = (detail.match(/将在\s*([^，,。]+?)\s*重置/) || [])[1] || "";
        const others = Object.entries(await this.aliases())
          .filter(([, v]) => v.model !== model)
          .slice(0, 6)
          .map(([n]) => "/" + n)
          .join(" ");
        throw new Error(
          `模型 ${model} 额度/频率受限${reset ? `（${reset} 重置）` : ""}。` +
          `可换其他别名：${others || "发 /aliases 查看"}`
        );
      }
      throw new Error(`网关返回 ${res.status}: ${detail.slice(0, 180)}`);
    }
    const d = await res.json();
    const content = d.choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((p) => p.text || "").join("");
    return "(模型返回空内容)";
  }

  /// 本机 agent CLI 后端：argv 数组调用，不经过 shell，默认禁用工具（纯聊天）
  async chatCli(aliasConf, history, prompt) {
    const args = cliArgs(aliasConf, history, prompt, this.cfg.maxHistory);
    const timeoutMs = Math.min((this.cfg.callTimeout || 180) * 1000, 300_000);
    return await new Promise((resolve, reject) => {
      let out = "", err = "", done = false;
      const child = spawn(aliasConf.bin || findCliBin(), args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error(`CLI 调用超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      child.stdout.on("data", (d) => { out += d.toString(); });
      child.stderr.on("data", (d) => { err += d.toString(); });
      child.once("error", (e) => {
        if (done) return;
        done = true; clearTimeout(timer);
        reject(new Error(`CLI 启动失败: ${e.message}`));
      });
      child.once("close", (code) => {
        if (done) return;
        done = true; clearTimeout(timer);
        const text = cleanCliOutput(out);
        if (/Authentication required/i.test(out + err)) {
          return reject(new Error("CLI 未登录：在本机终端运行 `codebuddy`，用 /login 登录后重试"));
        }
        if (code !== 0 && !text) return reject(new Error(`CLI 退出 ${code}: ${err.slice(0, 200)}`));
        if (!text) return reject(new Error(`CLI 无输出: ${(err || "").slice(0, 200)}`));
        resolve(text);
      });
    });
  }

  async chat(aliasConf, history, prompt) {
    if (aliasConf.type === "cli") return await this.chatCli(aliasConf, history, prompt);
    return await this.chatGateway(aliasConf.model, history, prompt);
  }

  async helpText() {
    const aliases = await this.aliases();
    const names = Object.keys(aliases);
    const cliNames = Object.entries(aliases).filter(([, v]) => v.type === "cli").map(([n]) => `/${n}`);
    const lines = [
      "WeChatClaw (magpie 插件版)",
      "用法: /别名 问题 单次提问；只发 /别名 持久切换",
      "",
      "可用模型别名: " + (names.length ? names.map((n) => `/${n}`).join(" ") : "(暂无，先在 magpie 添加 provider)"),
    ];
    if (cliNames.length) lines.push("本机 WorkBuddy CLI 模型: " + cliNames.join(" "));
    lines.push(
      "",
      "管理命令:",
      "  /help 或 /list        本帮助",
      "  /aliases              别名与模型对照",
      "  /agent <别名> <模型>  新增或改别名（写配置，热生效）",
      "  /agent <别名> cli:<模型>  新增本机 CLI 模型别名",
      "  /default <别名|none>  设置全局默认别名",
      "  /status               桥与网关状态",
      "  /new 或 /clear        清空当前会话上下文",
      "  /magpie <命令>        管理 magpie agent（/magpie help）",
    );
    return lines.join("\n");
  }

  async statusText(user) {
    const gw = await this.gatewayHealth();
    const models = await this.availableModels();
    const aliases = await this.aliases();
    const current = this.sessions.sessionTarget?.[user] || this.cfg.defaultAlias || "(未设置)";
    const bound = this.client?.isBound?.() ?? false;
    const cli = Object.keys(aliases).filter((n) => aliases[n].type === "cli");
    return [
      "WeChatClaw 桥接状态",
      `  微信绑定: ${bound ? "已绑定" : "未绑定"}`,
      `  magpie 网关: ${gw.ok ? `在线 (${gw.info})` : `离线 (${gw.info})`}`,
      `  网关模型: ${models.length ? models.length + " 个" : "0 个"}`,
      `  别名数: ${Object.keys(aliases).length}${cli.length ? `（CLI 后端 ${cli.length} 个）` : ""}`,
      `  当前会话默认: ${current}`,
    ].join("\n");
  }

  async aliasesText() {
    const aliases = await this.aliases();
    const entries = Object.entries(aliases);
    if (!entries.length) return "暂无别名。先在 magpie 添加 provider，或 /agent <别名> <模型> 手动定义。";
    return "别名 → 模型:\n" + entries.map(([n, v]) =>
      `  /${n} → ${v.model || "(未设置)"}  [${v.type === "cli" ? "CLI" : "网关"}${v.label ? " · " + v.label : ""}]`
    ).join("\n");
  }

  async handle(msg) {
    const user = msg.groupId ? `${msg.groupId}:${msg.fromUserId}` : msg.fromUserId;
    const text = String(msg.text || "").trim();
    if (!text) return [];

    const m = CMD_RE.exec(text);
    const alias = m ? m[1].toLowerCase() : "";
    const body = m ? m[2].trim() : text;
    const aliases = await this.aliases();

    // 管理命令
    if (alias && !Object.prototype.hasOwnProperty.call(aliases, alias)) {
      if (alias === "help" || alias === "list" || alias === "?") {
        return [await this.helpText()];
      }
      if (alias === "aliases") return [await this.aliasesText()];
      if (alias === "status") return [await this.statusText(user)];
      if (alias === "new" || alias === "clear") {
        const cur = this.sessions.sessionTarget?.[user] || this.cfg.defaultAlias || "default";
        this.histories.set(`${user}\u0000${cur}`, []);
        return [`已清空当前会话（/${cur}）的上下文。`];
      }
      if (alias === "default") {
        if (!body || body === "none" || body === "off") {
          this.cfg.defaultAlias = "";
          this.sessions.sessionTarget = {};
          saveSessions(this.sessions);
          return ["已取消默认别名，请发送 /别名 选择。"];
        }
        if (!aliases[body.toLowerCase()]) return [`未知别名 /${body}。发送 /aliases 查看。`];
        this.cfg.defaultAlias = body.toLowerCase();
        saveConfig(this.cfg);
        return [`全局默认别名已设为 /${this.cfg.defaultAlias}（${aliases[this.cfg.defaultAlias].model}）。`];
      }
      if (alias === "agent") {
        const parts = body.split(/\s+/);
        if (parts.length < 2) return ["用法: /agent <别名> <provider/model> [说明]，或 /agent <别名> cli:<模型>"];
        const [name, spec, ...label] = parts;
        if (!SAFE_ALIAS.test(name)) return ["别名只能含字母、数字、_ . -"];
        const isCli = /^cli:/i.test(spec);
        const model = isCli ? spec.slice(4) : spec;
        if (!SAFE_MODEL.test(model)) return ["模型名含非法字符"];
        const conf = {
          model,
          label: label.join(" ") || (isCli ? CLI_MODELS[model] || "WorkBuddy CLI" : "自定义"),
          ...(isCli ? { type: "cli" } : {}),
        };
        this.cfg.aliases = { ...(this.cfg.aliases || {}), [name]: conf };
        saveConfig(this.cfg);
        return [`已保存别名 /${name} → ${model}${isCli ? " (CLI)" : ""}（立即生效）。`];
      }
      if (alias === "magpie") {
        return [splitReply(await executeCommand(body, { magpieBin: this.cfg.magpieBin })).join("\n---\n")];
      }
      if (alias === "bind") {
        return ["微信绑定请打开插件的「WeChatClaw 桥接」页面点「扫码绑定」。"];
      }
      return [`未知别名 /${alias}。发送 /help 查看可用别名。`];
    }

    // 路由目标：显式别名优先，否则会话默认 / 全局默认
    let target = alias || this.sessions.sessionTarget?.[user] || this.cfg.defaultAlias || "";
    if (!target) return ["请先发送 /别名 选择模型，例如 /default 或 /help 查看可用别名。"];
    if (!aliases[target]) {
      delete this.sessions.sessionTarget?.[user];
      return [`别名 /${target} 已失效，请发送 /aliases 重新选择。`];
    }

    const conf = aliases[target];

    // 持久切换
    if (m && !body) {
      this.sessions.sessionTarget[user] = target;
      saveSessions(this.sessions);
      const gw = await this.gatewayHealth();
      const tail = conf.type === "cli"
        ? `本机 WorkBuddy CLI 模型 ${conf.model}`
        : `magpie 网关${gw.ok ? "在线" : "离线: " + gw.info}`;
      return [`已切换到 /${target}（${conf.model}）· ${tail}`];
    }

    // 单次提问
    if (conf.type !== "cli") {
      const gw = await this.gatewayHealth();
      if (!gw.ok) return [`❌ magpie 网关离线（${gw.info}），请确认 magpie 正在运行。`];
    }
    if (!conf.model) return [`❌ 别名 /${target} 尚未指向模型，使用 /agent ${target} <provider/model> 设置。`];

    const hist = this._history(user, target);
    try {
      const reply = await this.chat(conf, hist, body);
      hist.push({ role: "user", content: body }, { role: "assistant", content: reply });
      while (hist.length > (this.cfg.maxHistory || 20) * 2) hist.shift();
      return splitReply(reply).map((s) => stripMarkdown(s));
    } catch (e) {
      return [`❌ 调用 ${conf.model} 失败: ${String(e.message || e).slice(0, 220)}`];
    }
  }
}
