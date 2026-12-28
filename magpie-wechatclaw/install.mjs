// 跨平台安装脚本（Windows / macOS / Linux 通用，仅需 Node 或 Bun）
// 用法: node install.mjs
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const RUNTIME_JS = join(DIR, "page", "runtime.js");

function findMagpie() {
  if (process.env.MAGPIE_BIN) return process.env.MAGPIE_BIN;
  const exe = process.platform === "win32" ? "magpie.exe" : "magpie";
  for (const p of (process.env.PATH || "").split(delimiter)) {
    const c = join(p, exe);
    if (existsSync(c)) return c;
  }
  const fallback = join(homedir(), ".local", "bin", exe);
  return existsSync(fallback) ? fallback : "magpie";
}

function run(cmd, args) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit", windowsHide: true });
  return r.status === 0;
}

// 清空可能随包带来的本机运行时 token，由当前机器的插件宿主重新生成
writeFileSync(RUNTIME_JS, "window.__WECHATCLAW__ = null;\n");
console.log("已清空本机运行时 token\n");

const magpie = findMagpie();
console.log("1/3 安装插件到 magpie ...");
if (!run(magpie, ["plugin", "add", DIR])) {
  console.error("❌ 安装失败：请确认已安装 magpie，或设置 MAGPIE_BIN 指向 magpie 可执行文件。");
  process.exit(1);
}

console.log("\n2/3 运行本地自测 ...");
const node = process.execPath;
run(node, [join(DIR, "selftest.mjs")]);

console.log("\n3/3 状态 ...");
run(node, [join(DIR, "bin.mjs"), "status"]);

console.log(`
下一步：
  1) 在 magpie 左侧打开「WeChatClaw 桥接」页面，点「扫码绑定 / 换绑」，用微信扫码确认
     或复用本机已有 ClawBot 绑定: node bin.mjs import
  2) 在 magpie 里添加 provider 让网关有可用模型:
       magpie provider add deepseek sk-...
  3) 微信里发 /help 查看自动生成的模型别名，发 /magpie help 管理 agent。
`);
