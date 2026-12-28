// 经典脚本，不使用顶层 await
(async function () {
  const el = document.getElementById("opts");
  const btn = document.getElementById("bind-btn");
  const link = document.getElementById("bind-link");
  const hint = document.getElementById("bind-hint");
  const rt = typeof window.__WECHATCLAW__ === "object" && window.__WECHATCLAW__ ? window.__WECHATCLAW__ : null;

  if (rt && rt.port) {
    const url = `http://127.0.0.1:${rt.port}/?t=${encodeURIComponent(rt.token || "")}`;
    link.href = url;
    btn.onclick = async () => {
      try {
        if (typeof magpie !== "undefined" && typeof magpie.open === "function") {
          await magpie.open(url);
        } else {
          window.open(url, "_blank");
        }
      } catch (e) {
        hint.textContent = "自动打开失败，请点右侧「在新窗口打开」链接。";
      }
    };
  } else {
    btn.disabled = true;
    link.removeAttribute("href");
    hint.textContent = "本地扫码服务尚未就绪：请重启 magpie 或重新启用插件后再试。";
  }

  try {
    if (typeof magpie !== "undefined" && magpie.ready) await magpie.ready;
    const opts = typeof magpie !== "undefined" && magpie.options
      ? await magpie.options.get()
      : null;
    el.textContent = JSON.stringify(opts || {}, null, 2);
  } catch (e) {
    el.textContent = "（无选项：" + (e && e.message ? e.message : String(e)) + "）";
  }
})();
