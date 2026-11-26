"""
cookie_warmup / adapters.py —— 指纹浏览器「启动 / 取 CDP / 关闭」的适配层。

核心事实（决定了整个脚本的架构）：
    指纹与代理是**浏览器启动时**由指纹浏览器产品注入的（UA、时区、语言、WebGL、
    canvas noise、代理链路…）。如果自动化脚本自己用 Playwright launch 一个新浏览器，
    这些注入全部消失 —— 那就不是「在现有指纹环境里沉淀 cookie」，而是新开了一个干净的
    自动化浏览器。所以唯一正确的做法是：
        ① 让指纹浏览器启动环境（它注入指纹 + 走代理）
        ② 让它额外开一个 CDP 调试端口
        ③ 脚本通过 connect_over_cdp 接管**已经在跑的那个实例**
    本模块只负责 ①②，③ 在 browser.py。

不同产品的差异集中在两件事上（见下表的注释）：
    1) 启动接口的路径 / 方法 / 参数名
    2) 启动响应里 ws 地址的**嵌套位置**
        Identra    : {"ok":true, "cdp":{"wsUrl":"ws://...","httpUrl":"http://..."}}   ← 需请求时传 cdpPort
        AdsPower   : {"code":0, "data":{"ws":{"puppeteer":"ws://...","selenium":"..."}}}
        BitBrowser : {"success":true, "data":{"ws":"ws://...","http":"http://..."}}
        其它产品   : 用 CustomAdapter + config 里的 CUSTOM_* 模板描述
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Dict, Optional

import requests


class AdapterError(RuntimeError):
    """启动/查询/关闭链路的结构性失败（区别于「单个站点打不开」这种可跳过的失败）。"""


@dataclass
class CdpEndpoint:
    ws_url: str
    http_url: Optional[str] = None
    browser: Optional[str] = None
    raw: Optional[Dict[str, Any]] = None


def _dig(obj: Any, path: str) -> Any:
    """按 "data.ws.puppeteer" 这种点路径取值；任一层缺失返回 None。"""
    cur = obj
    for part in path.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return None
    return cur


def _fill(template: Any, profile_id: str) -> Any:
    """把模板里的 {profile_id} 占位符替换掉（递归处理 dict / list / str）。"""
    if isinstance(template, str):
        return template.replace("{profile_id}", profile_id)
    if isinstance(template, dict):
        return {k: _fill(v, profile_id) for k, v in template.items()}
    if isinstance(template, list):
        return [_fill(v, profile_id) for v in template]
    return template


class BaseAdapter:
    name = "base"

    def __init__(self, api_url: str, profile_id: str, api_key: str = "", timeout: int = 240):
        self.api_url = api_url.rstrip("/")
        self.profile_id = profile_id
        self.api_key = api_key
        self.timeout = timeout
        self.session = requests.Session()
        self.launch_meta: Dict[str, Any] = {}   # 启动接口的附加信息（环境状态等），仅用于打印

    # ---- HTTP 小工具 -------------------------------------------------------
    def _headers(self) -> Dict[str, str]:
        h = {"Content-Type": "application/json"}
        if self.api_key:
            h["x-fpb-token"] = self.api_key          # Identra token 模式
            h["Authorization"] = f"Bearer {self.api_key}"  # 兼容 Bearer 风格
        return h

    def _request(self, method: str, path: str, *, json_body=None, params=None) -> requests.Response:
        url = self.api_url + path
        try:
            resp = self.session.request(
                method, url, json=json_body, params=params,
                headers=self._headers(), timeout=self.timeout,
            )
        except requests.RequestException as e:
            raise AdapterError(f"{self.name}: 请求 {method} {url} 失败：{e}") from e
        return resp

    def _json(self, resp: requests.Response, what: str) -> Dict[str, Any]:
        try:
            return resp.json()
        except ValueError:
            raise AdapterError(
                f"{self.name}: {what} 返回非 JSON（HTTP {resp.status_code}）：{resp.text[:200]}"
            )

    # ---- 子类实现 ---------------------------------------------------------
    def start(self, cdp_port: Optional[int] = None) -> CdpEndpoint:
        raise NotImplementedError

    def get_cdp(self) -> Optional[CdpEndpoint]:
        """查询「当前已在运行」的会话的 CDP 端点；不支持或未运行返回 None。"""
        return None

    def stop(self) -> None:
        raise NotImplementedError


# ===========================================================================
# 1) Identra（本仓库自建指纹浏览器）
# ===========================================================================
class IdentraAdapter(BaseAdapter):
    name = "identra"

    def start(self, cdp_port: Optional[int] = None) -> CdpEndpoint:
        # C221：本脚本自己就是「预热」的执行体。若服务端在 launch 后自动拉起预热，
        # 而这里又不声明，就成了「启动→预热→启动→预热」的无限递归。
        # noAutoWarmup 是这条链路的第一道防线（服务端另有「同 profile 只跑一个」的锁）。
        body: Dict[str, Any] = {"noAutoWarmup": True}
        if cdp_port:
            # 关键：把 CDP 端口作为「启动参数」交给服务端。服务端会在 args 里加
            # --remote-debugging-port，并在响应里回传代查好的 webSocketDebuggerUrl。
            body["cdpPort"] = int(cdp_port)
        resp = self._request("POST", f"/api/browser/{self.profile_id}/launch", json_body=body)
        data = self._json(resp, "launch")

        if resp.status_code != 200 or not data.get("ok"):
            raise AdapterError(
                f"identra: 启动失败（HTTP {resp.status_code}）：{data.get('error') or resp.text[:200]}"
            )

        # 环境状态（体检结论 + 出口 IP/类型）—— 只用于打印，不参与逻辑
        self.launch_meta = {
            "envHealth": data.get("envHealth"),
            "launchSummary": data.get("launchSummary"),
            "proxySwitched": data.get("proxySwitched"),
        }

        cdp = data.get("cdp") or {}
        if cdp.get("wsUrl"):
            return CdpEndpoint(
                ws_url=cdp["wsUrl"], http_url=cdp.get("httpUrl"),
                browser=cdp.get("browser"), raw=cdp,
            )

        # 兜底：会话已在运行（服务端判定可复用）时，launch 不会重建，端口可能没开。
        existing = self.get_cdp()
        if existing:
            return existing

        raise AdapterError(
            "identra: 启动成功但没有 CDP 端点。可能原因："
            "①服务端版本过旧不支持 cdpPort；"
            f"②环境已在运行且启动时未带 --remote-debugging-port（先 stop 后重试）。"
            f"响应摘要：{json.dumps(data, ensure_ascii=False)[:300]}"
        )

    def get_cdp(self) -> Optional[CdpEndpoint]:
        resp = self._request("GET", f"/api/browser/{self.profile_id}/cdp")
        if resp.status_code != 200:
            return None
        data = self._json(resp, "cdp")
        cdp = data.get("cdp") or {}
        if not cdp.get("wsUrl"):
            return None
        return CdpEndpoint(
            ws_url=cdp["wsUrl"], http_url=cdp.get("httpUrl"),
            browser=cdp.get("browser"), raw=cdp,
        )

    def stop(self) -> None:
        resp = self._request("POST", f"/api/browser/{self.profile_id}/stop", json_body={})
        if resp.status_code not in (200, 404):
            raise AdapterError(f"identra: 关闭失败（HTTP {resp.status_code}）：{resp.text[:200]}")


# ===========================================================================
# 2) AdsPower
# ===========================================================================
class AdsPowerAdapter(BaseAdapter):
    """AdsPower 本地 API。

    启动：GET /api/v1/browser/start?user_id=<id>&headless=0
    响应：{"code":0,"data":{"ws":{"puppeteer":"ws://127.0.0.1:xxxxx/devtools/browser/...",
                                  "selenium":"127.0.0.1:xxxxx"}}}
         code!=0 时 msg 里有原因（例如环境不存在 / 已在运行）
    关闭：GET /api/v1/browser/stop?user_id=<id>
    """
    name = "adspower"

    def start(self, cdp_port: Optional[int] = None) -> CdpEndpoint:
        # AdsPower 自己管理调试端口，cdp_port 参数在这里无意义（保留签名以统一调用）
        resp = self._request(
            "GET", "/api/v1/browser/start",
            params={"user_id": self.profile_id, "headless": "0"},
        )
        data = self._json(resp, "start")
        if data.get("code") != 0:
            raise AdapterError(f"adspower: 启动失败：{data.get('msg') or data}")
        ws = _dig(data, "data.ws.puppeteer") or _dig(data, "data.ws")
        if not ws:
            raise AdapterError(f"adspower: 响应里没有 ws 地址：{json.dumps(data, ensure_ascii=False)[:300]}")
        self.launch_meta = {"raw": data.get("data")}
        return CdpEndpoint(ws_url=ws, raw=data.get("data"))

    def stop(self) -> None:
        resp = self._request("GET", "/api/v1/browser/stop", params={"user_id": self.profile_id})
        data = self._json(resp, "stop")
        if data.get("code") != 0:
            raise AdapterError(f"adspower: 关闭失败：{data.get('msg') or data}")


# ===========================================================================
# 3) 比特浏览器（BitBrowser）
# ===========================================================================
class BitBrowserAdapter(BaseAdapter):
    """比特浏览器本地 API。

    启动：POST /browser/open    body {"id":"<id>","queue":true}
    响应：{"success":true,"data":{"ws":"ws://127.0.0.1:xxxxx/devtools/browser/...",
                                  "http":"127.0.0.1:xxxxx","pid":1234}}
    关闭：POST /browser/close   body {"id":"<id>"}
    """
    name = "bitbrowser"

    def start(self, cdp_port: Optional[int] = None) -> CdpEndpoint:
        resp = self._request("POST", "/browser/open", json_body={"id": self.profile_id, "queue": True})
        data = self._json(resp, "open")
        if not data.get("success"):
            raise AdapterError(f"bitbrowser: 启动失败：{data.get('msg') or data}")
        ws = _dig(data, "data.ws")
        if not ws:
            raise AdapterError(f"bitbrowser: 响应里没有 ws 地址：{json.dumps(data, ensure_ascii=False)[:300]}")
        http = _dig(data, "data.http")
        if http and not str(http).startswith("http"):
            http = "http://" + str(http)
        self.launch_meta = {"raw": data.get("data")}
        return CdpEndpoint(ws_url=ws, http_url=http, raw=data.get("data"))

    def stop(self) -> None:
        resp = self._request("POST", "/browser/close", json_body={"id": self.profile_id})
        data = self._json(resp, "close")
        if not data.get("success"):
            raise AdapterError(f"bitbrowser: 关闭失败：{data.get('msg') or data}")


# ===========================================================================
# 4) 任意兼容接口（用 config.CUSTOM_* 模板描述）
# ===========================================================================
class CustomAdapter(BaseAdapter):
    name = "custom"

    def __init__(self, api_url: str, profile_id: str, api_key: str = "", timeout: int = 240,
                 template: Optional[Dict[str, Any]] = None):
        super().__init__(api_url, profile_id, api_key, timeout)
        self.tpl = template or {}

    def start(self, cdp_port: Optional[int] = None) -> CdpEndpoint:
        method = str(self.tpl.get("start_method", "POST")).upper()
        path = _fill(str(self.tpl.get("start_path", "/browser/open")), self.profile_id)
        body = _fill(self.tpl.get("start_body"), self.profile_id)
        query = _fill(self.tpl.get("start_query"), self.profile_id)
        resp = self._request(method, path, json_body=body, params=query or None)
        data = self._json(resp, "start")
        if resp.status_code >= 400:
            raise AdapterError(f"custom: 启动失败（HTTP {resp.status_code}）：{resp.text[:200]}")
        ws = _dig(data, str(self.tpl.get("ws_path", "data.ws")))
        if not ws:
            raise AdapterError(f"custom: 在 {self.tpl.get('ws_path')} 找不到 ws：{json.dumps(data, ensure_ascii=False)[:300]}")
        self.launch_meta = {"raw": data}
        return CdpEndpoint(ws_url=str(ws), raw=data)

    def stop(self) -> None:
        method = str(self.tpl.get("stop_method", "POST")).upper()
        path = _fill(str(self.tpl.get("stop_path", "/browser/close")), self.profile_id)
        body = _fill(self.tpl.get("stop_body"), self.profile_id)
        resp = self._request(method, path, json_body=body)
        if resp.status_code >= 400:
            raise AdapterError(f"custom: 关闭失败（HTTP {resp.status_code}）：{resp.text[:200]}")


def build_adapter(name: str, api_url: str, profile_id: str, api_key: str,
                  template: Optional[Dict[str, Any]] = None) -> BaseAdapter:
    """工厂：ADAPTER 名称 → 具体适配器实例。新增产品只要在这里加一条分支。"""
    key = (name or "identra").strip().lower()
    if key == "identra":
        return IdentraAdapter(api_url, profile_id, api_key)
    if key == "adspower":
        return AdsPowerAdapter(api_url, profile_id, api_key)
    if key == "bitbrowser":
        return BitBrowserAdapter(api_url, profile_id, api_key)
    if key == "custom":
        return CustomAdapter(api_url, profile_id, api_key, template=template)
    raise AdapterError(f"未知 ADAPTER：{name}（可选 identra / adspower / bitbrowser / custom）")
