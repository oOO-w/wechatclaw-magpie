// 异步网关钩子：保证插件宿主被唤醒时守护进程在跑；记录订阅登录失效事件
import { recordEvent } from "./commands.mjs";
import { ensureDaemon } from "./daemon.mjs";

export async function onRequest(_body, _ctx) {
  // 不修改请求；仅确保常驻守护进程在跑（单实例锁防重复）
  ensureDaemon();
}

export async function onSignIn(event, _ctx) {
  try {
    recordEvent({
      provider: event?.provider || "",
      providerName: event?.providerName || "",
      account: event?.account || "",
      state: event?.state || "",
    });
  } catch {}
}
