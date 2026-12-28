// 常驻守护进程：由 magpie 插件宿主按需拉起，宿主重启不影响它。
// 承载本地扫码服务 + ClawBot 长轮询，二者共用同一单实例锁。

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClawBotClient } from "./clawbot.mjs";
import { loadConfig, loadState, saveSessions, acquireLock, heartbeatLock, releaseLock, pidAlive, codeStamp, readLock, LOCK_FILE, STATE_FILE } from "./store.mjs";
import { Router } from "./router.mjs";
import { startUiService, stopUiService } from "./service.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lockFresh() {
  try {
    if (Date.now() - statSync(LOCK_FILE).mtimeMs >= 45_000) return false;
    const d = JSON.parse(readFileSync(LOCK_FILE, "utf8"));
    return pidAlive(d.pid);
  } catch {
    return false;
  }
}

/// 插件宿主调用：确保守护进程在跑（幂等）；代码版本变化时由宿主替换旧进程
export function ensureDaemon(options = {}) {
  const want = codeStamp();
  const lock = readLock();
  // 旧守护进程代码版本不同：宿主与守护进程同命名空间，可终止它并重新拉起
  if (lock && lock.pid && pidAlive(lock.pid) && lock.stamp !== want) {
    try { process.kill(lock.pid, "SIGTERM"); } catch {}
    try { unlinkSync(LOCK_FILE); } catch {}
    console.error(`[wechatclaw] 代码已更新，宿主替换旧守护进程 pid=${lock.pid}`);
  }
  if (lockFresh()) return false;
  if (!acquireLock(LOCK_FILE, want)) return false; // 刚被别的实例抢到
  releaseLock(); // 交给守护进程去持有
  const script = join(HERE, "daemon.mjs");
  try {
    const child = spawn(process.execPath, [script], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
    });
    child.unref();
    return true;
  } catch (e) {
    console.error(`[wechatclaw] 拉起守护进程失败: ${e.message}`);
    return false;
  }
}

/// 守护进程主流程
async function runDaemon(options = {}) {
  const stamp = codeStamp();
  if (!acquireLock(LOCK_FILE, stamp)) {
    console.error("[wechatclaw] 守护进程已存在，退出");
    process.exit(0);
  }
  // 代码变更由宿主加载新代码时统一替换旧守护进程（见 ensureDaemon），
  // 守护进程自身不做自杀式重载，避免与宿主的拉起逻辑竞态导致双实例或反复重启。
  const hb = setInterval(() => heartbeatLock(LOCK_FILE, stamp), 15_000);
  hb.unref?.();
  const cleanup = () => { clearInterval(hb); stopUiService(); releaseLock(); };
  process.once("exit", cleanup);
  process.once("SIGINT", () => process.exit(0));
  process.once("SIGTERM", () => process.exit(0));

  const cfg = loadConfig(options);
  const statePath = cfg.stateFile || STATE_FILE;
  const sessions = loadSessionsSafe();

  const startBridge = () => {
    const client = new ClawBotClient(loadState(statePath), statePath);
    if (!client.isBound()) {
      console.error("[wechatclaw] 尚未绑定微信，等待扫码（本地服务已就绪）");
      return;
    }
    if (bridgeRunning) return;
    bridgeRunning = true;
    const router = new Router(cfg, client, sessions);
    const seen = new Set(sessions.seenIds || []);
    console.error("[wechatclaw] ClawBot 长轮询已启动");
    (async () => {
      let fail = 0;
      while (true) {
        try {
          const msgs = await client.getUpdates();
          fail = 0;
          for (const m of msgs) {
            if (m.messageType !== 1 || !m.text || !m.messageId) continue;
            if (seen.has(m.messageId)) continue;
            seen.add(m.messageId);
            if (seen.size > 500) seen.delete(seen.values().next().value);
            sessions.seenIds = [...seen];
            saveSessions(sessions);
            try {
              const replies = await router.handle(m);
              for (const r of replies) {
                await client.sendMessage(m.fromUserId, r, m.contextToken);
                m.contextToken = "";
              }
            } catch (e) {
              console.error(`[wechatclaw] 处理消息失败: ${e.message}`);
              await client.sendMessage(m.fromUserId, `桥内部错误: ${String(e.message).slice(0, 120)}`, m.contextToken);
            }
          }
        } catch (e) {
          fail++;
          console.error(`[wechatclaw] 轮询异常(${fail}): ${e.message}`);
          await sleep(fail <= 2 ? 2000 : 20_000);
        }
        await sleep(cfg.pollInterval || 500);
      }
    })();
  };

  let bridgeRunning = false;
  const ui = await startUiService({ ...options, onBound: startBridge });
  console.error(`[wechatclaw] 守护进程已启动 pid=${process.pid} 扫码服务=${ui.port}`);
  startBridge();

  // 扫码绑定后状态文件变化：若尚未启动长轮询，定期复查一次
  setInterval(() => { if (!bridgeRunning) startBridge(); }, 5000).unref?.();
}

function loadSessionsSafe() {
  try {
    return JSON.parse(readFileSync(join(process.env.HOME || "", ".config/magpie/wechatclaw-sessions.json"), "utf8"));
  } catch {
    return { sessionTarget: {}, seenIds: [] };
  }
}

// 仅作为独立进程运行时启动
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runDaemon().catch((e) => { console.error("[wechatclaw] 守护进程异常:", e); process.exit(1); });
}

export const _daemonInternal = { runDaemon, ensureDaemon };
