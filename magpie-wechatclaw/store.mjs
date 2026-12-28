// 配置、微信绑定状态、会话路由与单实例锁

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, openSync, closeSync, statSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_FILES = ["index.mjs", "hooks.mjs", "daemon.mjs", "router.mjs", "service.mjs", "commands.mjs", "clawbot.mjs", "store.mjs", "qr.mjs", "bin.mjs"];

/// 代码指纹：核心模块任一变化都会改变它，用于守护进程自动重载
export function codeStamp() {
  let s = "";
  for (const f of CORE_FILES) {
    try {
      const st = statSync(join(HERE, f));
      s += `${f}:${st.size}:${Math.round(st.mtimeMs)}|`;
    } catch {}
  }
  return createHash("sha1").update(s).digest("hex").slice(0, 12);
}

export const CONFIG_DIR = join(homedir(), ".config", "magpie");
export const CONFIG_FILE = join(CONFIG_DIR, "wechatclaw.json");
export const STATE_FILE = join(CONFIG_DIR, "wechatclaw-state.json");
export const SESSIONS_FILE = join(CONFIG_DIR, "wechatclaw-sessions.json");
export const LOCK_FILE = join(CONFIG_DIR, "wechatclaw.lock");

export function defaultConfig() {
  return {
    gateway: "http://127.0.0.1:3425",
    aliases: {},        // { 别名: { model: "provider/model", label: "说明" } }
    autoAliases: true,  // 自动按 magpie 网关可用模型生成别名
    defaultAlias: "",
    maxHistory: 20,
    callTimeout: 180,
    pollInterval: 500,
    stateFile: STATE_FILE,
  };
}

function readJson(path, fallback = {}) {
  if (!existsSync(path)) return { ...fallback };
  try {
    return { ...fallback, ...JSON.parse(readFileSync(path, "utf8")) };
  } catch {
    return { ...fallback };
  }
}

/// 跨平台原子写入：Windows 上 renameSync 不能覆盖已存在文件，需先删目标
export function atomicWrite(path, data, mode = 0o600) {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, data, { mode });
  try {
    renameSync(tmp, path);
  } catch {
    try { unlinkSync(path); renameSync(tmp, path); }
    catch { writeFileSync(path, data, { mode }); try { unlinkSync(tmp); } catch {} }
  }
}

function writeJson(path, obj) {
  atomicWrite(path, JSON.stringify(obj, null, 2), 0o600);
}

export function loadConfig(options = {}) {
  const cfg = readJson(CONFIG_FILE, defaultConfig());
  return { ...cfg, ...options };
}

export function saveConfig(cfg) {
  writeJson(CONFIG_FILE, cfg);
}

export function loadState(path = STATE_FILE) {
  return readJson(path, {});
}

export function saveState(state, path = STATE_FILE) {
  writeJson(path, state);
}

export function loadSessions() {
  return readJson(SESSIONS_FILE, { sessionTarget: {}, seenIds: [] });
}

export function saveSessions(sessions) {
  // 限制 seenIds 体积
  sessions.seenIds = (sessions.seenIds || []).slice(-500);
  writeJson(SESSIONS_FILE, sessions);
}

/**
 * 单实例锁：同一微信号只允许一条 iLink 轮询连接。
 * 锁文件每秒由持有者刷新 mtime；超过 STALE_MS 视为失效可接管。
 */
const STALE_MS = 45_000;
let lockFd = null;

export function pidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export function readLock(path = LOCK_FILE) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

export function acquireLock(path = LOCK_FILE, stamp = "") {
  mkdirSync(join(path, ".."), { recursive: true });
  try {
    const st = statSync(path);
    const fresh = Date.now() - st.mtimeMs < STALE_MS;
    if (fresh) {
      let pid = 0;
      try { pid = JSON.parse(readFileSync(path, "utf8")).pid; } catch {}
      // 锁新鲜但持有者进程已死：清掉残留锁再抢
      if (pidAlive(pid)) return false;
      unlinkSync(path);
    }
  } catch {}
  try {
    lockFd = openSync(path, "wx", 0o600);
    writeFileSync(lockFd, JSON.stringify({ pid: process.pid, at: Date.now(), stamp }));
    closeSync(lockFd);
    lockFd = null;
    return true;
  } catch {
    return false;
  }
}

export function heartbeatLock(path = LOCK_FILE, stamp = "") {
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, at: Date.now(), stamp }));
  } catch {}
}

export function releaseLock(path = LOCK_FILE) {
  try {
    const d = JSON.parse(readFileSync(path, "utf8"));
    if (d.pid === process.pid) unlinkSync(path);
  } catch {}
}
