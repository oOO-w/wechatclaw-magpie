#!/usr/bin/env bash
# 打一个干净的分发包给朋友：不含本机 token、绑定状态与会话记录
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$DIR/magpie-wechatclaw.zip}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cp -a "$DIR" "$TMP/magpie-wechatclaw"
echo 'window.__WECHATCLAW__ = null;' > "$TMP/magpie-wechatclaw/page/runtime.js"
rm -f "$TMP/magpie-wechatclaw"/*.zip

(cd "$TMP" && zip -qr "$OUT" magpie-wechatclaw)
echo "已打包: $OUT"
echo "朋友解压后运行: bash magpie-wechatclaw/install.sh"
