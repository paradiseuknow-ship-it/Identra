"""
cookie_warmup / sites.py —— 高权重站点池 + 自定义站点加载。

为什么是这些站：Cookie 的「价值」来自域名权重与被第三方追踪的广度。
访问一个高权重站（Wikipedia / BBC / Amazon）一次，往往能同时拿到该站自有 cookie
+ 它内嵌的第三方（CDN、分析、广告、身份图谱）写入的 cookie，这些才是后续站点
判定「这个浏览器有历史」的依据。小众站访问 50 个也不如大型站 3 个。

站点池按语区分组：
    intl —— 英语/国际站
    de   —— 德语区站（德国出口的「真实用户」更常访问这些，轨迹更自洽）
新增站点只需在下面列表里加一行；也可在同目录放 sites.json 覆盖（见 load_sites）。
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from typing import List, Optional


@dataclass(frozen=True)
class Site:
    name: str
    url: str
    group: str = "intl"
    weight: float = 1.0          # 被抽中的相对权重（越大越常被选）
    expect_consent: bool = False  # 该站有 CMP 同意弹窗（仅用于日志提示，不参与判定）
    note: str = ""


# ---------------------------------------------------------------------------
# 内置站点池
# ---------------------------------------------------------------------------
BUILTIN: List[Site] = [
    # ---------- 国际 / 英语 ----------
    Site("Wikipedia (EN)", "https://en.wikipedia.org/wiki/Main_Page", "intl", 1.4,
         note="无 CMP；cookie 少但域名权重极高，是浏览器『有历史』的基线"),
    Site("Wikipedia (随机条目)", "https://en.wikipedia.org/wiki/Special:Random", "intl", 1.0),
    Site("BBC", "https://www.bbc.com/", "intl", 1.2, expect_consent=True),
    Site("CNN", "https://edition.cnn.com/", "intl", 1.0, expect_consent=True),
    Site("The Guardian", "https://www.theguardian.com/international", "intl", 1.0, expect_consent=True),
    Site("YouTube", "https://www.youtube.com/", "intl", 1.1, expect_consent=True,
         note="Google 系 cookie（NID/SID 等）对后续 Google 生态站点识别影响最大"),
    Site("Google", "https://www.google.com/", "intl", 1.1, expect_consent=True),
    Site("Bing", "https://www.bing.com/", "intl", 0.9, expect_consent=True),
    Site("Reddit", "https://www.reddit.com/", "intl", 0.8, expect_consent=True),
    Site("Amazon", "https://www.amazon.com/", "intl", 0.7, expect_consent=True,
         note="反爬较强，可能出 Robot Check；失败即跳过，属预期"),
    Site("Stack Overflow", "https://stackoverflow.com/", "intl", 0.8, expect_consent=True),
    Site("GitHub", "https://github.com/", "intl", 0.7),

    # ---------- 德语区（德国出口环境更自洽） ----------
    Site("Wikipedia (DE)", "https://de.wikipedia.org/wiki/Wikipedia:Hauptseite", "de", 1.4),
    Site("DER SPIEGEL", "https://www.spiegel.de/", "de", 1.2, expect_consent=True),
    Site("DIE ZEIT", "https://www.zeit.de/index", "de", 1.0, expect_consent=True),
    Site("heise online", "https://www.heise.de/", "de", 1.0, expect_consent=True),
    Site("Amazon (DE)", "https://www.amazon.de/", "de", 0.7, expect_consent=True),
    Site("eBay (DE)", "https://www.ebay.de/", "de", 0.8, expect_consent=True),
    Site("Google (DE)", "https://www.google.de/", "de", 1.1, expect_consent=True),
    Site("Web.de", "https://web.de/", "de", 0.6, expect_consent=True),
]


def load_sites(group: str = "auto", custom_path: Optional[str] = None) -> List[Site]:
    """返回本次可抽样的站点列表。

    group: "auto" | "de" | "intl" | "all"
        auto —— 由调用方先判断出口国家后传入 "de"/"intl"（本函数不猜）
        all  —— 不分组，全部参与抽样
    custom_path: 可选 JSON 文件，形如
        [{"name": "...", "url": "https://...", "group": "de", "weight": 1.0}, ...]
        给了就**整体替换**内置池（避免「内置 + 自定义」混在一起难以预期）。
    """
    pool = BUILTIN
    if custom_path and os.path.exists(custom_path):
        with open(custom_path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        pool = [
            Site(
                name=str(item.get("name") or item["url"]),
                url=str(item["url"]),
                group=str(item.get("group", "intl")),
                weight=float(item.get("weight", 1.0)),
                expect_consent=bool(item.get("expect_consent", False)),
                note=str(item.get("note", "")),
            )
            for item in raw
        ]

    if group in ("auto", "all", ""):
        return list(pool)
    filtered = [s for s in pool if s.group == group]
    return filtered or list(pool)
