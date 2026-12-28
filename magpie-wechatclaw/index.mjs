// magpie 插件入口：确保常驻守护进程在跑，并提供工具给 agent 管理别名/命令
// 守护进程（daemon.mjs）承载扫码服务 + ClawBot 长轮询，宿主重启不影响它。

import { ClawBotClient } from "./clawbot.mjs";
import { loadConfig, loadState, saveConfig, loadSessions, STATE_FILE } from "./store.mjs";
import { Router } from "./router.mjs";
import { executeCommand } from "./commands.mjs";
import { ensureDaemon } from "./daemon.mjs";

const WeChatClawPlugin = async (_input, options = {}) => {
  ensureDaemon(options || {});
  const cfg = () => loadConfig(options || {});

  return {
    tool: {
      wechatclaw_status: {
        description: "查看 WeChatClaw 桥接状态：微信绑定、magpie 网关、别名与会话路由",
        args: { type: "object", properties: {} },
        async execute() {
          const c = cfg();
          const client = new ClawBotClient(loadState(c.stateFile || STATE_FILE), c.stateFile || STATE_FILE);
          const router = new Router(c, client, loadSessions());
          return [await router.statusText(""), await router.aliasesText()].join("\n\n");
        },
      },
      wechatclaw_aliases: {
        description: "列出 WeChatClaw 的 /别名 与对应 magpie 网关模型",
        args: { type: "object", properties: {} },
        async execute() {
          return await new Router(cfg(), null, loadSessions()).aliasesText();
        },
      },
      wechatclaw_set_alias: {
        description: "新增或修改 WeChatClaw 的 /别名，可指向 magpie 网关模型或本机 WorkBuddy CLI 模型（如 hy4.1-flash）",
        args: {
          type: "object",
          properties: {
            name: { type: "string", description: "别名（字母数字 _ . -，最多32字符）" },
            model: { type: "string", description: "模型 id；网关型如 deepseek/deepseek-chat，CLI 型如 hy4.1-flash" },
            label: { type: "string", description: "可选说明" },
            type: { type: "string", description: "gateway（默认，magpie 网关）或 cli（本机 codebuddy CLI）" },
          },
          required: ["name", "model"],
        },
        async execute({ name, model, label, type }) {
          if (!/^[A-Za-z0-9_.-]{1,32}$/.test(name || "")) return "别名格式不合法";
          if (!/^[A-Za-z0-9_./@:+=.-]{1,96}$/.test(model || "")) return "模型名格式不合法";
          const isCli = type === "cli" || /^cli:/i.test(model || "");
          const id = isCli ? String(model).replace(/^cli:/i, "") : model;
          const c = cfg();
          c.aliases = { ...(c.aliases || {}), [name]: {
            model: id,
            label: label || (isCli ? "WorkBuddy CLI" : "自定义"),
            ...(isCli ? { type: "cli" } : {}),
          } };
          saveConfig(c);
          return `已保存 /${name} → ${id}${isCli ? " (CLI)" : ""}`;
        },
      },
      wechatclaw_login: {
        description: "获取微信官方 ClawBot 登录二维码，扫码后自动保存绑定",
        args: { type: "object", properties: {} },
        async execute() {
          const c = cfg();
          const statePath = c.stateFile || STATE_FILE;
          const client = new ClawBotClient(loadState(statePath), statePath);
          const q = await client.getQrcode();
          client.pollLogin(q.qrcode).then((ok) => {
            console.error(`[wechatclaw] 扫码结果: ${ok ? "已绑定" : "超时"}`);
          });
          return `已后台等待扫码。也可以打开插件的「WeChatClaw 桥接」页面点「扫码绑定」查看二维码：\n${q.img}`;
        },
      },
      wechatclaw_command: {
        description: "在微信桥里执行一条白名单 magpie 管理命令（如 ls / models / use / save）",
        args: {
          type: "object",
          properties: { command: { type: "string", description: "magpie 子命令，如 ls、models、use work" } },
          required: ["command"],
        },
        async execute({ command }) {
          return await executeCommand(command, { magpieBin: cfg().magpieBin });
        },
      },
    },
  };
};

export const _internal = { ensureDaemon };
export default { id: "wechatclaw", server: WeChatClawPlugin };
