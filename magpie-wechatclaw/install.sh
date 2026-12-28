#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
MAGPIE="${MAGPIE_BIN:-$(command -v magpie || echo "$HOME/.local/bin/magpie")}"

# 清空可能随包带来的本机运行时 token，由当前机器的插件宿主重新生成
echo 'window.__WECHATCLAW__ = null;' > "$DIR/page/runtime.js"

echo "1/3 安装插件到 magpie ..."
"$MAGPIE" plugin add "$DIR"

echo "2/3 运行本地自测 ..."
node "$DIR/selftest.mjs" || echo "（自测有失败项，请看上方输出）"

echo "3/3 状态 ..."
node "$DIR/bin.mjs" status

cat <<'EOF'

下一步：
  1) 在 magpie 左侧打开「WeChatClaw 桥接」页面，点「扫码绑定 / 换绑」，用微信扫码确认
     也可复用本机已有 ClawBot 绑定: node bin.mjs import
  2) 在 magpie 里添加 provider 让网关有可用模型:
       magpie provider add deepseek sk-...
  3) 微信里发 /help 查看自动生成的模型别名，发 /magpie help 管理 agent。
EOF
