"""
cookie_warmup / browser.py —— 通过 CDP 接管「已经在跑」的指纹浏览器。

关键约束（这段是整个方案能成立的原因）：
    只能用 connect_over_cdp 接管既有实例，**不能** Playwright 自己 launch。
    自己 launch 出来的浏览器是一个全新的自动化浏览器：没有注入的 UA/时区/WebGL/
    canvas noise，也没有产品配置的代理链路 —— cookie 会写到一个跟目标环境无关的
    磁盘目录里，等于什么都没做。

接管后的两个副作用必须知道：
    1) browser.close() 会**真的关闭浏览器**（连同用户的窗口）。所以本模块只提供
       disconnect（不调用 close），需要关闭时走上层 adapter.stop()。
    2) contexts[0] 就是产品建立的 persistent context；在这个 context 上新开页面，
       产品注入的 init script 仍然生效（注入挂在 context 级别，由服务端那一侧维护）。
"""

from __future__ import annotations

import time
from typing import Optional, Tuple

import config as cfg


class AttachError(RuntimeError):
    pass


def connect_with_retry(pw, ws_url: str):
    """连接 CDP，带重试。

    为什么要重试：Chromium 打印 "DevTools listening on ws://..." 到端口真正可连之间，
    存在几百毫秒到两秒的窗口期；launch 接口往往在这个窗口期就已经返回了。
    """
    last_err: Optional[Exception] = None
    for attempt in range(1, cfg.CDP_CONNECT_RETRIES + 1):
        try:
            return pw.chromium.connect_over_cdp(ws_url, timeout=15000)
        except Exception as e:  # noqa: BLE001 —— 这里必须兜住所有连接类异常重试
            last_err = e
            if attempt < cfg.CDP_CONNECT_RETRIES:
                time.sleep(cfg.CDP_CONNECT_INTERVAL_S)
    raise AttachError(
        f"接管 CDP 失败（{ws_url}）：{last_err}\n"
        "排查：①浏览器是否真的在跑 ②CDP_PORT 是否与产品启动时一致 ③端口是否被别的进程占用"
    )


def pick_context(browser):
    """取产品建立的 persistent context（接管时通常只有一个）。"""
    try:
        contexts = browser.contexts
    except Exception:
        contexts = []
    if contexts:
        return contexts[0]
    # 极少数产品接管后不暴露 contexts，此时创建一个（cookie 仍写同一 profile）
    return browser.new_context()


def open_work_page(context, reuse_first: bool = False) -> Tuple[object, bool]:
    """打开本次任务专用页面。

    返回 (page, created)。created=True 表示是本模块新建的，收尾时需要关闭它，
    以免给用户窗口留下垃圾标签页。
    """
    if reuse_first:
        try:
            if context.pages:
                return context.pages[0], False
        except Exception:
            pass
    return context.new_page(), True


# 指纹快照：只读、不产生用户事件，风控不可见；用于回答「接管后指纹有没有漂」。
FINGERPRINT_JS = """() => {
  const c = document.createElement('canvas');
  const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
  let renderer = null;
  try {
    const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
    renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null;
  } catch (e) {}
  return {
    ua: navigator.userAgent,
    webdriver: navigator.webdriver,
    language: navigator.language,
    languages: (navigator.languages || []).join(','),
    platform: navigator.platform,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    screen: [screen.width, screen.height],
    dpr: window.devicePixelRatio,
    webgl: renderer,
  };
}"""


def fingerprint_snapshot(page) -> dict:
    """读取指纹面（用于报告里证明「接管没有破坏环境」）。失败返回空 dict。"""
    try:
        return page.evaluate(FINGERPRINT_JS)
    except Exception:
        return {}
