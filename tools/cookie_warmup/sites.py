"""
cookie_warmup / sites.py —— 国家 → 高权重本土站点池（C222 升级）

为什么是这些站：Cookie 的「价值」来自域名权重与被第三方追踪的广度。访问一个高权重站
（Wikipedia / BBC / Amazon）一次，往往能同时拿到该站自有 cookie + 它内嵌的第三方
（CDN、分析、广告、身份图谱）写入的 cookie —— 这些才是后续站点判定「这个浏览器有历史」
的依据。小众站访问 50 个也不如大型站 3 个。

C222 的两点升级：
1. **按出口国家选池**：DE / FR / US / IT 各自一套本土站（德国出口访问 zeit/spiegel 才自洽，
   拿美国池跑德国 IP 本身就是一条「不合理轨迹」），未配置的国家回退 GLOBAL。
2. **三类别覆盖 + 乱序**：每个站带 category（news / shop / tool），抽样时尽量每类各占一个，
   最后打乱顺序 —— 不同环境之间的访问序列因此不重合。

站点数据在 `sites_config.json`（与代码分离，加国家不用改代码）。
"""

from __future__ import annotations

import json
import os
import random
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Set, Tuple

CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sites_config.json")

# 未配置国家时的兜底池
FALLBACK_COUNTRY = "GLOBAL"
CATEGORY_ORDER = ("news", "shop", "tool")

DEFAULT_THRESHOLDS = {"cookies": 100, "domains": 30}


@dataclass(frozen=True)
class Site:
    name: str
    url: str
    group: str = FALLBACK_COUNTRY   # C222 起 group 语义 = 国家码（DE/FR/US/IT/GLOBAL）
    weight: float = 1.0             # 被抽中的相对权重（越大越常被选）
    expect_consent: bool = False    # 该站通常有 CMP（仅日志提示，不参与判定）
    note: str = ""
    category: str = "news"          # news | shop | tool


_config_cache: Optional[Dict[str, Any]] = None


# ---------------------------------------------------------------------------
# 配置加载
# ---------------------------------------------------------------------------
def load_config(path: Optional[str] = None, reload: bool = False) -> Dict[str, Any]:
    """读 sites_config.json（进程内缓存）。任何解析失败都退回空配置而不是抛错 ——
    站点池坏了不该让整个预热任务起不来。"""
    global _config_cache
    if _config_cache is not None and path is None and not reload:
        return _config_cache
    target = path or CONFIG_PATH
    cfg: Dict[str, Any] = {}
    try:
        with open(target, "r", encoding="utf-8") as f:
            cfg = json.load(f) or {}
    except Exception:
        cfg = {}
    if path is None:
        _config_cache = cfg
    return cfg


def thresholds() -> Dict[str, int]:
    """成熟环境阈值（Cookie 总数 / 覆盖域名数）。可在 sites_config.json 的
    matureCheck 段覆盖，缺项用默认 100 / 30。"""
    raw = (load_config().get("matureCheck") or {})
    out = dict(DEFAULT_THRESHOLDS)
    for k in ("cookies", "domains"):
        try:
            v = int(raw.get(k))
            if v > 0:
                out[k] = v
        except (TypeError, ValueError):
            pass
    return out


def available_countries() -> List[str]:
    return [k for k in (load_config().get("countries") or {}).keys()]


def is_mature(cookie_total: int, domain_total: int, force: bool = False,
              th: Optional[Dict[str, int]] = None) -> Dict[str, Any]:
    """成熟度判定（纯函数，便于离线断言）。

    规则：Cookie 总数 >= 阈值 **且** 覆盖域名数 >= 阈值 ⇒ 已成熟。
    两个条件都要满足：只看 Cookie 数会被「一个站写了一堆 cookie」骗过去；
    域名数才代表「足迹的广度」。force=True 时照跑（环境重置 / 长期闲置唤醒）。
    """
    t = th or thresholds()
    cookies = int(cookie_total or 0)
    domains = int(domain_total or 0)
    mature = cookies >= t["cookies"] and domains >= t["domains"]
    return {
        "cookies": cookies,
        "domains": domains,
        "threshold": t,
        "mature": mature,
        "forced": bool(force),
        "skip": bool(mature and not force),
    }


def _sites_of(country: str) -> List[Site]:
    countries = load_config().get("countries") or {}
    block = countries.get(country) or {}
    out: List[Site] = []
    for item in (block.get("sites") or []):
        if not isinstance(item, dict) or not item.get("url"):
            continue
        out.append(Site(
            name=str(item.get("name") or item["url"]),
            url=str(item["url"]),
            group=country,
            weight=float(item.get("weight", 1.0)),
            expect_consent=bool(item.get("expect_consent", False)),
            note=str(item.get("note", "")),
            category=str(item.get("category") or "news"),
        ))
    return out


def country_sites(country_code: Optional[str]) -> Tuple[str, List[Site]]:
    """按国家码取站点池。返回 (实际使用的国家码, 站点列表)。

    未配置的国家（如 JP/GB 还没加）⇒ 回退 GLOBAL，**不报错**：预热仍要能跑，
    只是轨迹的「本土性」弱一些。
    """
    cc = str(country_code or "").strip().upper()
    if cc in ("UK",):
        cc = "GB"
    if cc and cc in (load_config().get("countries") or {}):
        pool = _sites_of(cc)
        if pool:
            return cc, pool
    return FALLBACK_COUNTRY, _sites_of(FALLBACK_COUNTRY)


def load_sites(group: str = "auto", custom_path: Optional[str] = None) -> List[Site]:
    """兼容旧调用：group 可传国家码 / "auto" / "all"。

    custom_path: 可选 JSON 文件，形如
        [{"name": "...", "url": "https://...", "category": "news", "weight": 1.0}, ...]
        给了就**整体替换**内置池（避免「内置 + 自定义」混在一起难以预期）。
    """
    if custom_path and os.path.exists(custom_path):
        try:
            with open(custom_path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):        # 也接受 {"sites": [...]}
                raw = raw.get("sites") or []
            return [
                Site(
                    name=str(item.get("name") or item["url"]),
                    url=str(item["url"]),
                    group=str(item.get("group") or item.get("country") or "CUSTOM"),
                    weight=float(item.get("weight", 1.0)),
                    expect_consent=bool(item.get("expect_consent", False)),
                    note=str(item.get("note", "")),
                    category=str(item.get("category") or "news"),
                )
                for item in raw
                if isinstance(item, dict) and item.get("url")
            ]
        except Exception:
            pass   # 自定义文件坏了就退回内置池，不让任务起不来

    g = str(group or "auto").upper()
    if g in ("AUTO", "ALL", ""):
        # auto 没有国家信息时的语义：用 GLOBAL（调用方应先用 country_sites 判国家）
        return _sites_of(FALLBACK_COUNTRY)
    return country_sites(g)[1]


# ---------------------------------------------------------------------------
# 抽样：三类别覆盖 + 乱序
# ---------------------------------------------------------------------------
def _weighted_one(cands: List[Site], rng: random.Random) -> Site:
    total = sum(max(s.weight, 0.01) for s in cands)
    r = rng.uniform(0, total)
    acc = 0.0
    for s in cands:
        acc += max(s.weight, 0.01)
        if r <= acc:
            return s
    return cands[-1]


def pick_sites(pool: List[Site], n: int, rng: Optional[random.Random] = None,
               exclude: Optional[Set[str]] = None) -> List[Site]:
    """从池中抽 n 个站：先按类别轮转各取一个（n>=3 时覆盖 news/shop/tool），
    剩余名额加权补足，最后**打乱顺序**。

    为什么先分类别：真实用户不会「连看 3 个新闻站」；三类各一更接近自然轨迹，
    也让不同环境之间的序列天然不重合。

    C240：exclude 是**续跑批次**用的 —— 达标续跑时不能重复访问同一批站
    （同一环境反复访问同一批站会形成机械规律，是风险信号而不是收益）。
    被排除的站若让池子抽不满，会自然少抽几个而不是重复。
    """
    rng = rng or random
    pool = [s for s in pool if s and s.url]
    if not pool:
        return []
    n = max(1, min(int(n), len(pool)))

    by_cat: Dict[str, List[Site]] = {}
    for s in pool:
        by_cat.setdefault(s.category or "news", []).append(s)

    picked: List[Site] = []
    used = set()

    def take(cands: List[Site]) -> None:
        cands = [s for s in cands
                 if s.url not in used and not (exclude and s.url in exclude)]
        if not cands:
            return
        s = _weighted_one(cands, rng)
        picked.append(s)
        used.add(s.url)

    order = list(CATEGORY_ORDER)
    rng.shuffle(order)
    for cat in order:
        if len(picked) >= n:
            break
        take(by_cat.get(cat, []))

    # 还差就全池加权补（含类别为空的池）
    guard = 0
    while len(picked) < n and guard < 100:
        guard += 1
        rest = [s for s in pool if s.url not in used and not (exclude and s.url in exclude)]
        if not rest:
            break
        take(rest)

    rng.shuffle(picked)
    return picked
