#!/usr/bin/env node
// WeChatClaw 插件的本地管理命令
// node bin.mjs login | status | import | logout | test <消息> | daemon | stop

import { existsSync, readFileSync, unlinkSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ClawBotClient } from "./clawbot.mjs";
import { loadConfig, loadState, saveState, loadSessions, STATE_FILE, CONFIG_FILE, SESSIONS_FILE, LOCK_FILE } from "./store.mjs";
import { Router } from "./router.mjs";

const args = process.argv.slice(2);
const cmd = args[0] || "help";

async function main() {
  const cfg = loadConfig();
  const statePath = cfg.stateFile || STATE_FILE;

  if (cmd === "login") {
    const client = new ClawBotClient(loadState(statePath), statePath);
    const q = await client.getQrcode();
    console.log("请用微信扫描以下二维码（或用微信打开链接）绑定官方 ClawBot：");
    console.log(q.img || q.qrcode);
    console.log("等待扫码确认…（Ctrl+C 取消）");
    const ok = await client.pollLogin(q.qrcode, { onStatus: (s) => console.log(`  状态: ${s}`) });
    console.log(ok ? `✅ 绑定成功，状态已写入 ${statePath}` : "❌ 登录超时，请重试");
    process.exit(ok ? 0 : 1);
  }

  if (cmd === "status") {
    const st = loadState(statePath);
    const gw = await new Router(cfg, null, loadSessions()).gatewayHealth();
    console.log("WeChatClaw 插件状态");
    console.log(`  配置: ${CONFIG_FILE}`);
    console.log(`  绑定: ${statePath} ${st.bot_token ? "✅ 已绑定" : "❌ 未绑定"}`);
    console.log(`  会话: ${SESSIONS_FILE}`);
    console.log(`  锁文件: ${LOCK_FILE} ${existsSync(LOCK_FILE) ? "（存在）" : "（无）"}`);
    console.log(`  magpie 网关: ${gw.ok ? `✅ 在线 ${gw.info}` : `❌ 离线 ${gw.info}`}`);
    console.log(await new Router(cfg, null, loadSessions()).aliasesText());
    return;
  }

  if (cmd === "import") {
    const candidates = [
      join(homedir(), ".ilink-bridge", "state.json"),
      ...(() => {
        const dir = join(homedir(), ".dsh", "clawbot", "accounts");
        try { return readdirSync(dir).filter((f) => f.endsWith(".json") && !f.includes("context-tokens")).map((f) => join(dir, f)); } catch { return []; }
      })(),
    ];
    for (const p of candidates) {
      if (!existsSync(p)) continue;
      try {
        const d = JSON.parse(readFileSync(p, "utf8"));
        const token = d.bot_token || d.token;
        if (!token) continue;
        const st = {
          bot_token: token,
          base_url: d.base_url || d.baseUrl || "https://ilinkai.weixin.qq.com",
          ilink_bot_id: d.ilink_bot_id || "",
          ilink_user_id: d.ilink_user_id || d.userId || "",
          get_updates_buf: "",
          saved_at: Date.now() / 1000,
        };
        saveState(st, statePath);
        console.log(`✅ 已从 ${p} 导入绑定凭据 → ${statePath}`);
        console.log("⚠️  注意：同一微信号只能有一条轮询连接，请确认旧桥（ilink-bridge / DSH ClawBot）已停用，否则会抢消息。");
        return;
      } catch (e) {
        console.log(`跳过 ${p}: ${e.message}`);
      }
    }
    console.log("❌ 没有找到可导入的 ClawBot 凭据，请运行 node bin.mjs login");
    process.exit(1);
  }

  if (cmd === "logout") {
    if (existsSync(statePath)) unlinkSync(statePath);
    console.log("已清除微信绑定状态");
    return;
  }

  if (cmd === "test") {
    const text = args.slice(1).join(" ");
    if (!text) { console.log("用法: node bin.mjs test '/help' 或 '/magpie ls'"); process.exit(1); }
    const router = new Router(cfg, new ClawBotClient(loadState(statePath), statePath), loadSessions());
    const replies = await router.handle({ text, fromUserId: "local-test", contextToken: "" });
    console.log(replies.join("\n---\n"));
    return;
  }

  if (cmd === "daemon") {
    const { _daemonInternal } = await import("./daemon.mjs");
    await _daemonInternal.runDaemon(cfg);
    return; // 常驻
  }

  if (cmd === "stop") {
    try {
      const d = JSON.parse(readFileSync(LOCK_FILE, "utf8"));
      if (d.pid && d.pid !== process.pid) {
        try { process.kill(d.pid, "SIGTERM"); } catch {}
      }
      console.log(`已停止守护进程 (pid ${d.pid})`);
    } catch {
      console.log("守护进程未在运行");
    }
    try { unlinkSync(LOCK_FILE); } catch {}
    return;
  }

  console.log(`WeChatClaw 插件命令：
  node bin.mjs login          扫码绑定官方 ClawBot
  node bin.mjs import         从本机已有 ClawBot 凭据导入绑定
  node bin.mjs status         查看绑定、网关与别名
  node bin.mjs logout         清除绑定
  node bin.mjs test '<消息>'  本地模拟一条微信消息（不发微信）
  node bin.mjs daemon         前台运行常驻守护进程（一般由 magpie 宿主自动拉起）
  node bin.mjs stop           停止常驻守护进程
`);
}

main().catch((e) => { console.error(e); process.exit(1); });
