// 插件内本地扫码服务：只监听 127.0.0.1，供 magpie 插件页面的「扫码绑定」打开
// 解决 magpie 页面沙盒 connect-src 'none' 无法直连微信服务器的问题。
// 不依赖 Bun 专有 API，Bun / Node 均可运行。

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { writeFileSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClawBotClient } from "./clawbot.mjs";
import { qrSvgDataUrl } from "./qr.mjs";
import { loadConfig, loadState, STATE_FILE, CONFIG_FILE, CONFIG_DIR } from "./store.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNTIME_JS = join(HERE, "page", "runtime.js");
const UI_TOKEN_FILE = join(CONFIG_DIR, "wechatclaw-ui-token");
const DEFAULT_UI_PORT = 18098;

let server = null;
let pending = null; // { qrcode, img, startedAt, error?, status? }
let boundNotified = false;

// token 持久化：magpie 的插件宿主可能被多次拉起，所有宿主必须共用同一 token
function loadToken() {
  try {
    if (existsSync(UI_TOKEN_FILE)) {
      const t = readFileSync(UI_TOKEN_FILE, "utf8").trim();
      if (t) return t;
    }
  } catch {}
  const t = randomBytes(16).toString("hex");
  try {
    mkdirSync(dirname(UI_TOKEN_FILE), { recursive: true });
    writeFileSync(UI_TOKEN_FILE, t, { mode: 0o600 });
  } catch {}
  return t;
}
const loginToken = loadToken();

function send(res, code, body, type = "application/json; charset=utf-8") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function authorized(req, url) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : (url.searchParams.get("t") || "");
  return t === loginToken;
}

function writeRuntime(port) {
  try {
    writeFileSync(RUNTIME_JS,
      `window.__WECHATCLAW__ = ${JSON.stringify({ port, token: loginToken })};\n`,
      { mode: 0o644 });
  } catch (e) {
    console.error(`[wechatclaw] 写入页面运行时信息失败: ${e.message}`);
  }
}

function loginHtml(port, token) {
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WeChatClaw 扫码绑定</title>
<style>
  :root{color-scheme:light}
  body{margin:0;font:14px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif;background:#f7f8fa;color:#1f2329;display:flex;justify-content:center;padding:36px 16px}
  .card{background:#fff;border:1px solid #e5e6eb;border-radius:12px;padding:24px 28px;max-width:420px;width:100%;box-shadow:0 2px 10px rgba(0,0,0,.04)}
  h1{font-size:19px;margin:0 0 6px}
  .sub{color:#646a73;margin:0 0 18px}
  .qr{width:220px;height:220px;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;background:#fafbfc;border:1px dashed #e5e6eb;border-radius:8px}
  .qr img{max-width:100%;max-height:100%}
  button{background:#07c160;color:#fff;border:0;border-radius:8px;padding:9px 18px;font-size:14px;cursor:pointer}
  button:disabled{opacity:.5;cursor:default}
  .msg{margin-top:14px;padding:10px 12px;border-radius:8px;background:#f2f3f5;min-height:20px}
  .ok{background:#e8f8ee;color:#0a7a35}
  .err{background:#fff1f0;color:#c0392b}
  code{background:#f2f3f5;padding:1px 5px;border-radius:4px;font-size:12px}
</style>
</head>
<body>
<div class="card">
  <h1>微信官方 ClawBot 扫码绑定</h1>
  <p class="sub">由 magpie 的 WeChatClaw 插件提供，扫码后自动保存绑定并开始长轮询。</p>
  <div class="qr" id="qr"><span>点击下方按钮获取二维码</span></div>
  <button id="btn">获取二维码</button>
  <div class="msg" id="msg">准备就绪</div>
  <p class="sub" style="margin-top:16px;font-size:12px">绑定信息仅保存在本机 <code>~/.config/magpie/wechatclaw-state.json</code>。</p>
</div>
<script>
const TOKEN = ${JSON.stringify(token)};
const qr = document.getElementById('qr'), btn = document.getElementById('btn'), msg = document.getElementById('msg');
let pollTimer = null;
function setMsg(text, cls){ msg.textContent = text; msg.className = 'msg' + (cls ? ' ' + cls : ''); }
async function api(path, opts){
  const r = await fetch(path, Object.assign({ headers: { Authorization: 'Bearer ' + TOKEN } }, opts || {}));
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
  return d;
}
async function poll(qrcode){
  clearTimeout(pollTimer);
  try {
    const s = await api('/api/poll?qrcode=' + encodeURIComponent(qrcode));
    if (s.status === 'confirmed') {
      btn.disabled = false; btn.textContent = '重新绑定';
      setMsg('✅ 绑定成功！magpie 正在启动 ClawBot 长轮询，可以关闭本页了。', 'ok');
      return;
    }
    if (s.status === 'expired') { setMsg('二维码已过期，请重新获取'); btn.disabled = false; return; }
    if (s.status === 'error') { setMsg('轮询异常：' + (s.error || '未知')); }
    else setMsg('等待扫码确认…（' + (s.status || 'wait') + '）');
    pollTimer = setTimeout(() => poll(qrcode), 1800);
  } catch (e) {
    setMsg('轮询失败：' + e.message, 'err');
    pollTimer = setTimeout(() => poll(qrcode), 4000);
  }
}
btn.onclick = async () => {
  btn.disabled = true; btn.textContent = '获取中…'; setMsg('正在向微信服务器请求二维码…');
  try {
    const d = await api('/api/qr', { method: 'POST' });
    qr.innerHTML = '';
    if (d.img) { const im = document.createElement('img'); im.src = d.img; im.alt = 'ClawBot 二维码'; qr.appendChild(im); }
    else qr.textContent = '二维码内容：' + d.qrcode;
    const oldLink = document.getElementById('open-link');
    if (oldLink) oldLink.remove();
    if (d.link) {
      const a = document.createElement('a');
      a.id = 'open-link'; a.href = d.link; a.target = '_blank'; a.rel = 'noreferrer';
      a.textContent = '手机上打不开？点此在浏览器打开绑定链接';
      a.style.cssText = 'display:inline-block;margin-top:10px;font-size:12px;color:#1f2329';
      btn.parentNode.appendChild(a);
    }
    setMsg('请用微信扫描二维码，并在手机上确认');
    btn.textContent = '重新获取二维码'; btn.disabled = false;
    poll(d.qrcode);
  } catch (e) {
    setMsg('获取二维码失败：' + e.message + '（请检查网络/代理）', 'err');
    btn.disabled = false; btn.textContent = '重试';
  }
};
api('/api/status').then(s => {
  if (s.bound) setMsg('当前已绑定微信 ClawBot。如需换绑，点上方按钮重新扫码。', 'ok');
}).catch(()=>{});
</script>
</body>
</html>`;
}

export function startUiService(options = {}) {
  if (server) return { port: server.address().port, token: loginToken };
  const cfg = loadConfig(options);
  const port = options.uiPort ?? cfg.uiPort ?? DEFAULT_UI_PORT;
  const statePath = cfg.stateFile || STATE_FILE;
  const onBound = options.onBound || (() => {});

  const client = () => new ClawBotClient(loadState(statePath), statePath);

  server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    if (!authorized(req, url)) return send(res, 401, { error: "未授权" });

    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        return send(res, 200, loginHtml(port, loginToken), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/api/status") {
        const st = loadState(statePath);
        return send(res, 200, {
          bound: Boolean(st.bot_token),
          polling: Boolean(pending),
          config: CONFIG_FILE,
          stateFile: statePath,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/qr") {
        const c = client();
        const q = await c.getQrcode();
        // 微信返回的 img 是 https://liteapp.weixin.qq.com/q/... 链接而非图片，
        // 需要把它本身编码成二维码图片供微信扫码
        const qrImg = /^https?:\/\//i.test(q.img || "") ? qrSvgDataUrl(q.img) : q.img;
        const cur = { qrcode: q.qrcode, img: qrImg, link: q.img, startedAt: Date.now(), status: "wait" };
        pending = cur;
        const isCurrent = () => pending === cur;
        // 后台轮询扫码结果，成功后保存绑定并通知宿主启动长轮询
        c.pollLogin(q.qrcode, {
          timeoutMs: 300_000,
          onStatus: (s) => { if (isCurrent()) pending.status = s; },
        }).then((ok) => {
          if (!isCurrent()) return; // 已被新的二维码取代
          if (ok) {
            pending = null;
            boundNotified = true;
            onBound();
          } else {
            pending.status = "timeout";
          }
        }).catch((e) => {
          if (isCurrent()) { pending.error = e.message; pending.status = "error"; }
        });
        return send(res, 200, { qrcode: q.qrcode, img: qrImg, link: q.img });
      }
      if (req.method === "GET" && url.pathname === "/api/poll") {
        const qrcode = url.searchParams.get("qrcode") || "";
        if (!pending || (qrcode && qrcode !== pending.qrcode)) {
          return send(res, 200, { status: loadState(statePath).bot_token ? "confirmed" : "none" });
        }
        return send(res, 200, { status: pending.status || "wait", error: pending.error || "" });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 200, { error: e.message });
    }
  });

  return new Promise((resolve) => {
    const onError = (e) => {
      if (e.code === "EADDRINUSE" && port !== 0) {
        // 另一个宿主实例已在固定端口提供服务，共用同一 token，页面照常可用
        server = null;
        if (options.runtimeFile !== false) writeRuntime(port);
        console.error(`[wechatclaw] 端口 ${port} 已由另一插件宿主提供服务，复用之`);
        resolve({ port, token: loginToken });
      } else {
        console.error(`[wechatclaw] 本地扫码服务启动失败: ${e.message}`);
        server = null;
        resolve({ port: 0, token: loginToken });
      }
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      const actual = server.address().port;
      if (options.runtimeFile !== false) writeRuntime(actual);
      console.error(`[wechatclaw] 本地扫码服务已就绪: http://127.0.0.1:${actual}/`);
      resolve({ port: actual, token: loginToken });
    });
  });
}

export function stopUiService(clearRuntime = false) {
  if (server) { try { server.close(); } catch {} server = null; }
  if (clearRuntime) {
    try { if (existsSync(RUNTIME_JS)) writeFileSync(RUNTIME_JS, "window.__WECHATCLAW__ = null;\n"); } catch {}
  }
}

export const _serviceInternal = { get server() { return server; }, get token() { return loginToken; }, RUNTIME_JS };
