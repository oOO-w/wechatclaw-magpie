// 微信官方 ClawBot / iLink 通道层（纯 JS，零依赖）
// 协议依据：@tencent-weixin/openclaw-weixin v2.1.1（与本机 ilink.py 一致）

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

export const BASE_URL = "https://ilinkai.weixin.qq.com";
export const CHANNEL_VERSION = "2.1.1";
const APP_ID = "bot";
const APP_CLIENT_VERSION = 0x00020101; // 131329

function commonHeaders() {
  return {
    "iLink-App-Id": APP_ID,
    "iLink-App-ClientVersion": String(APP_CLIENT_VERSION),
  };
}

function postHeaders(token) {
  const n = randomBytes(4).readUInt32BE(0);
  return {
    ...commonHeaders(),
    "Content-Type": "application/json",
    "AuthorizationType": "ilink_bot_token",
    "Authorization": `Bearer ${token}`,
    "X-WECHAT-UIN": Buffer.from(String(n)).toString("base64"),
  };
}

function baseInfo() {
  return { channel_version: CHANNEL_VERSION };
}

async function request(url, init = {}, timeoutMs = 40_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal, redirect: "follow" });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} ${res.statusText}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function stripMarkdown(text) {
  return String(text || "")
    .replace(/```[\w-]*\n?/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

export function extractText(itemList) {
  const parts = [];
  for (const item of itemList || []) {
    if (item.type === 1 && item.text_item) parts.push(item.text_item.text || "");
    else if (item.type === 3 && item.voice_item?.text) parts.push(item.voice_item.text);
  }
  return parts.filter(Boolean).join("\n");
}

export function parseMessage(raw) {
  return {
    seq: raw.seq || 0,
    messageId: String(raw.message_id || ""),
    fromUserId: raw.from_user_id || "",
    toUserId: raw.to_user_id || "",
    sessionId: raw.session_id || "",
    groupId: raw.group_id || "",
    messageType: raw.message_type || 0,
    messageState: raw.message_state || 0,
    contextToken: raw.context_token || "",
    text: extractText(raw.item_list),
    createTimeMs: raw.create_time_ms || 0,
  };
}

export class ClawBotClient {
  constructor(state, statePath) {
    this.state = state;
    this.statePath = statePath;
    this.pausedUntil = 0;
  }

  save() {
    if (!this.statePath) return;
    mkdirSync(dirname(this.statePath), { recursive: true });
    const tmp = this.statePath + ".tmp";
    const data = JSON.stringify({ ...this.state, saved_at: Date.now() / 1000 }, null, 2);
    writeFileSync(tmp, data, { mode: 0o600 });
    try {
      renameSync(tmp, this.statePath);
    } catch {
      // Windows: renameSync 不能覆盖已存在文件
      try { unlinkSync(this.statePath); renameSync(tmp, this.statePath); }
      catch { writeFileSync(this.statePath, data, { mode: 0o600 }); try { unlinkSync(tmp); } catch {} }
    }
  }

  isBound() {
    return Boolean(this.state?.bot_token);
  }

  /// 扫码登录：返回 { qrcode, img }；随后 pollLogin(qrcode)
  async getQrcode() {
    const url = `${BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=3`;
    const d = await request(url, { headers: commonHeaders() });
    if (d.ret !== undefined && d.ret !== 0) throw new Error(`获取二维码失败: ${JSON.stringify(d)}`);
    return { qrcode: d.qrcode, img: d.qrcode_img_content };
  }

  async pollLogin(qrcode, { onStatus = () => {}, timeoutMs = 300_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let host = BASE_URL;
    let refresh = 0;
    while (Date.now() < deadline) {
      try {
        const d = await request(`${host}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
          { headers: commonHeaders() }, 35_000);
        const status = d.status || "";
        onStatus(status);
        if (status === "confirmed") {
          this.state = {
            bot_token: d.bot_token || "",
            base_url: d.baseurl || BASE_URL,
            ilink_bot_id: d.ilink_bot_id || "",
            ilink_user_id: d.ilink_user_id || "",
            get_updates_buf: "",
            saved_at: Date.now() / 1000,
          };
          this.save();
          return true;
        }
        if (status === "scaned_but_redirect" && d.redirect_host) {
          host = `https://${d.redirect_host}`;
          continue;
        }
        if (status === "expired") {
          if (++refresh > 3) throw new Error("二维码多次过期，请重新登录");
          const q = await this.getQrcode();
          qrcode = q.qrcode;
          onStatus("refresh");
          continue;
        }
      } catch (e) {
        onStatus(`error:${e.message}`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    return false;
  }

  async getUpdates() {
    if (Date.now() < this.pausedUntil) return [];
    if (!this.isBound()) throw new Error("尚未绑定微信，请先运行登录");
    const body = JSON.stringify({ get_updates_buf: this.state.get_updates_buf || "", base_info: baseInfo() });
    let d;
    try {
      d = await request(`${this.state.base_url || BASE_URL}/ilink/bot/getupdates`, {
        method: "POST",
        headers: postHeaders(this.state.bot_token),
        body,
      }, 40_000);
    } catch (e) {
      if (e.status === 401 || e.status === 403) throw new Error("token 已失效，请重新扫码绑定");
      throw e;
    }
    if (d.errcode === -14) {
      this.pausedUntil = Date.now() + 3600_000;
      return [];
    }
    if (d.get_updates_buf !== undefined && d.get_updates_buf !== null) {
      this.state.get_updates_buf = d.get_updates_buf;
      this.state.saved_at = Date.now() / 1000;
      this.save();
    }
    return (d.msgs || []).map(parseMessage);
  }

  async sendMessage(toUserId, text, contextToken = "") {
    if (!this.isBound()) return false;
    const msg = {
      to_user_id: toUserId,
      client_id: `magpie-wechatclaw-${Date.now()}`,
      message_type: 2,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: stripMarkdown(text) } }],
    };
    if (contextToken) msg.context_token = contextToken;
    try {
      await request(`${this.state.base_url || BASE_URL}/ilink/bot/sendmessage`, {
        method: "POST",
        headers: postHeaders(this.state.bot_token),
        body: JSON.stringify({ msg, base_info: baseInfo() }),
      }, 20_000);
      return true;
    } catch (e) {
      console.error(`[wechatclaw] 发送消息失败: ${e.message}`);
      return false;
    }
  }
}

export function readStateFile(path) {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}
