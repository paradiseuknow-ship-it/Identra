"""
cookie_warmup / warmup.py —— 单个站点的浏览编排（「把一趟浏览演得像人」）。

一次完整的单站浏览顺序（每一步都可以失败而不影响整体）：
    打开 → 处理 cookie 同意 → 阅读停顿（含手部微动）→ 分轮滚动（偶尔回滚）
    → 随机点 1~2 个站内普通链接（点开—停留—返回）→ 记录 cookie 增量

关于「为什么要点击站内链接」：只在首页停留拿到的多是首页投放的分析类 cookie；
点进二级页会产生站内跳转链路（pageview/refErr/会话时长/事件序列），这才是站点
判断「这是一次真实访问」的依据，也才会写入更多会话级与个性化 cookie。
"""

from __future__ import annotations

import random
import re
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List
from urllib.parse import urlparse

import config as cfg
import consent as consent_mod
import human

# 点击候选的排除规则：这些链接点下去要么跳出站点、要么触发登出/下载/弹窗，
# 都不该出现在「随便逛逛」的行为里。
BAD_HREF = re.compile(
    r"(logout|log-out|signout|sign-out|signin|sign-in|/login|/register|/signup|"
    r"/cart|/checkout|/account|/wp-admin|/admin|/download|/print/|"
    r"\.(pdf|zip|rar|exe|msi|dmg|apk|iso|mp4|mp3)(\?|$)|"
    r"^(mailto:|tel:|javascript:)|"
    r"/(de|en|fr|es|it|nl|pl|tr|ru)/?$)",
    re.I,
)

# 从当前 DOM 里收集可见链接（只取视口附近，真实用户只点看得见的东西）
LINKS_JS = """() => {
  const out = [];
  const vh = window.innerHeight || 800;
  document.querySelectorAll('a[href]').forEach((a) => {
    const href = a.href || '';
    if (!/^https?:/i.test(href)) return;
    if (a.target === '_blank') return;                 // 避免新窗口，流程更可控
    const r = a.getBoundingClientRect();
    if (r.width < 40 || r.height < 12) return;         // 过滤图标/空链接
    if (r.top < -20 || r.top > vh * 1.8) return;       // 只要视口附近
    const t = (a.innerText || '').replace(/\\s+/g, ' ').trim();
    // 只要「有可读文本」的链接：图片链接 / 含内联标签文本的会用 textContent 回落到
    // <img class=...> 这种噪声，点下去行为不可控（可能直跳广告或下载）。
    if (t.length < 3 || t.indexOf('<') >= 0 || t.indexOf('class=') >= 0) return;
    out.push({ href, text: t.slice(0, 60) });
  });
  return out.slice(0, 300);
}"""

MARK_JS = """(arg) => {
  const a = Array.from(document.querySelectorAll('a[href]')).find((x) => x.href === arg.href);
  if (!a) return false;
  a.setAttribute('data-cw-pick', arg.mark);
  return true;
}"""


@dataclass
class SiteOutcome:
    name: str
    url: str
    group: str
    ok: bool = False
    reason: str = ""
    http_status: int = 0
    title: str = ""
    seconds: float = 0.0
    scrolls: int = 0
    clicks: int = 0
    consent: bool = False
    cookies_before: int = 0
    cookies_after: int = 0
    domains_before: int = 0
    domains_after: int = 0
    new_domains: List[str] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "name": self.name, "url": self.url, "group": self.group, "ok": self.ok,
            "reason": self.reason, "http_status": self.http_status, "title": self.title,
            "seconds": round(self.seconds, 1), "scrolls": self.scrolls, "clicks": self.clicks,
            "consent": self.consent,
            "cookies": [self.cookies_before, self.cookies_after],
            "domains": [self.domains_before, self.domains_after],
            "new_domains": self.new_domains,
            "notes": self.notes,
        }


def cookie_snapshot(context) -> Dict[str, Any]:
    """当前 context 的 cookie 快照（含 httpOnly —— document.cookie 看不到的那部分）。"""
    try:
        jar = context.cookies()
    except Exception:
        return {"total": 0, "domains": set(), "names": set()}
    domains = set()
    names = set()
    for c in jar:
        d = str(c.get("domain", "")).lstrip(".").lower()
        if d:
            domains.add(d)
        names.add((d, str(c.get("name", ""))))
    return {"total": len(jar), "domains": domains, "names": names}


def _same_site(href: str, base_url: str) -> bool:
    try:
        a = urlparse(href)
        b = urlparse(base_url)
    except Exception:
        return False
    ha = a.netloc.lower().removeprefix("www.")
    hb = b.netloc.lower().removeprefix("www.")
    return ha == hb


def _pick_links(page, base_url: str) -> List[Dict[str, str]]:
    try:
        raw = page.evaluate(LINKS_JS) or []
    except Exception:
        return []
    picked = []
    for item in raw:
        href = str(item.get("href") or "")
        if not _same_site(href, base_url):
            continue
        if BAD_HREF.search(href):
            continue
        picked.append({"href": href, "text": str(item.get("text") or "")})
    random.shuffle(picked)
    return picked[:25]


def _click_one_link(page, context, site_url: str, outcome: SiteOutcome) -> bool:
    """点一个站内链接，停留，然后尽量回到原页。成功返回 True。"""
    candidates = _pick_links(page, site_url)
    if not candidates:
        outcome.notes.append("无可点站内链接")
        return False

    for cand in candidates[:6]:
        mark = f"cw{random.randint(10000, 99999)}"
        try:
            if not page.evaluate(MARK_JS, {"href": cand["href"], "mark": mark}):
                continue
            handle = page.query_selector(f'[data-cw-pick="{mark}"]')
            if handle is None:
                continue
        except Exception:
            continue

        pages_before = len(context.pages)
        url_before = page.url
        if not human.human_click_handle(page, handle):
            continue

        # 点击后：等导航落定（有的站点是 SPA 客户端路由，不会有 load 事件）
        page.wait_for_timeout(random.randint(700, 1600))
        try:
            page.wait_for_load_state("domcontentloaded", timeout=8000)
        except Exception:
            pass

        # 万一开了新标签页：关掉它，流程保持在单标签内
        try:
            if len(context.pages) > pages_before:
                newest = context.pages[-1]
                if newest is not page:
                    newest.close()
        except Exception:
            pass

        outcome.notes.append(f"点击: {cand['text'][:28] or cand['href'][:40]}")
        # 在新页面上读一会儿并滚动
        human.human_pause(page, *cfg.PAUSE_AFTER_CLICK)
        outcome.scrolls += human.human_scroll(page, rounds=random.randint(1, 2))

        # 返回原页（真实用户看完二级页会退回继续看）
        if page.url != url_before:
            try:
                page.go_back(timeout=15000, wait_until="domcontentloaded")
            except Exception:
                try:
                    page.goto(url_before, timeout=cfg.PAGE_TIMEOUT_MS,
                              wait_until=cfg.PAGE_GOTO_WAIT_UNTIL)
                except Exception:
                    pass
        page.wait_for_timeout(random.randint(400, 1200))
        return True

    outcome.notes.append("候选链接均未能点击")
    return False


def wait_network_ready(page, probe_url: str, budget_s: float = None, on_wait=None) -> Dict[str, Any]:
    """C256 首启就绪门：反复用**真实目标站**做 commit 级探测，直到浏览器能拿到响应。

    为什么需要它（实测，同一出口 IP 91.32.53.244）：
      · 已有 profile 再启动 → 3/3 站 200（首站 83s）；
      · 全新 profile 首启   → 3/3 站各 30.0s TimeoutError，cookie 0→0；
      · 同一环境 3 分钟后   → 3/3 站可达（10.3s / 5.0s / 4.5s）。
    旧实现把这段窗口的必然失败写成「代理不可达」，等于把用户推向「换 IP」这个错误方向。

    判据是「拿到 HTTP 响应」（wait_until='commit'），不是「页面渲染完成」——
    首启期连首字节都拿不到，commit 足以区分「通/不通」，且不会被广告资源拖住。

    返回 {ok, waitedS, tries, lastError}，由调用方决定怎么展示（绝不静默）。
    """
    budget = float(budget_s if budget_s is not None else cfg.READY_BUDGET_S)
    per_try = int(cfg.READY_PROBE_TIMEOUT_MS)
    gap = float(cfg.READY_RETRY_GAP_S)
    started = time.time()
    deadline = started + budget
    tries = 0
    last_err = ""
    while True:
        tries += 1
        try:
            page.goto(probe_url, timeout=per_try, wait_until="commit")
            return {"ok": True, "waitedS": round(time.time() - started, 1), "tries": tries, "lastError": ""}
        except Exception as e:  # noqa: BLE001 —— 探测本身绝不向上抛
            last_err = type(e).__name__
            waited = time.time() - started
            if waited + gap >= deadline:
                return {"ok": False, "waitedS": round(waited, 1), "tries": tries, "lastError": last_err}
            if on_wait:
                on_wait(waited, tries, last_err)
            time.sleep(gap)


def browse_site(page, context, site) -> SiteOutcome:
    """浏览单个站点。任何异常都在本层转成 ok=False，绝不向上抛（保证整体不中断）。"""
    outcome = SiteOutcome(name=site.name, url=site.url, group=site.group)
    started = time.time()
    # C222：本站在目标停留时长（30~60s）。先定目标、动作做完再补足，
    # 而不是开头一次性 sleep —— 「打开页面就不动 20 秒」是最容易被判机器人的形态。
    target_stay = random.uniform(*cfg.SITE_STAY_SECONDS)

    before = cookie_snapshot(context)
    outcome.cookies_before = before["total"]
    outcome.domains_before = len(before["domains"])

    # C256：就绪门已把「首启不可用窗口」挡在外面了，但站点级抖动仍会让某站首跳超时。
    # 补一次重试（同一 URL、同样预算），仍然失败才算这一站失败 —— 「一次超时就判死」
    # 会让报告把偶发拥塞说成「全部失败」。
    nav_err = None
    attempts = 1 + max(0, int(cfg.SITE_NAV_RETRIES))
    for attempt in range(attempts):
        try:
            resp = page.goto(site.url, timeout=cfg.PAGE_TIMEOUT_MS, wait_until=cfg.PAGE_GOTO_WAIT_UNTIL)
            nav_err = None
            outcome.http_status = getattr(resp, "status", 0) or 0
            if outcome.http_status >= 400:
                outcome.notes.append(f"HTTP {outcome.http_status}")
            try:
                outcome.title = (page.title() or "")[:80]
            except Exception:
                outcome.title = ""
            if attempt > 0:
                outcome.notes.append(f"第 {attempt + 1} 次导航成功（首次 {nav_err or '失败'}）")
            break
        except Exception as e:  # noqa: BLE001 —— 单站失败必须吞掉
            nav_err = type(e).__name__
            if attempt + 1 < attempts:
                outcome.notes.append(f"导航第 {attempt + 1} 次失败（{nav_err}）⇒ 重试")
                time.sleep(2)
    if nav_err is not None:
        outcome.reason = f"导航失败: {nav_err}"
        outcome.seconds = time.time() - started
        outcome.cookies_after = outcome.cookies_before
        outcome.domains_after = outcome.domains_before
        return outcome

    # 站点级反爬页识别（仅提示，不算失败——有的站挑战页也会种 cookie）
    title_l = (outcome.title or "").lower()
    if any(k in title_l for k in ("robot check", "attention required", "access denied", "just a moment")):
        outcome.notes.append("疑似反爬挑战页")

    # ① cookie 同意（欧洲站不点就等于白跑）
    #    先快试一次；很多 CMP 在首屏渲染后 2~5s 才注入，所以「阅读」之后再补一次。
    #    这也更贴近真实用户：先看内容，弹窗跳出来才点。
    outcome.consent = consent_mod.accept_consent(page, wait_s=1.5, max_attempts=2, note=outcome.notes,
                                                verbose_fail=False)
    if outcome.consent:
        human.human_pause(page, *cfg.PAUSE_AFTER_CONSENT)

    # ② 阅读停顿（期间有手部微动）
    human.human_pause(page, *cfg.READ_PAUSE)

    # ③ 延迟注入的 CMP 补一次（已命中则不重复点，避免二次弹窗）
    if not outcome.consent:
        outcome.consent = consent_mod.accept_consent(page, wait_s=0.4, max_attempts=2, note=outcome.notes)
        if outcome.consent:
            human.human_pause(page, *cfg.PAUSE_AFTER_CONSENT)

    # ④ 分轮滚动
    outcome.scrolls += human.human_scroll(page)

    # ⑤ 随机点 1~2 个站内链接
    want_clicks = random.randint(*cfg.CLICKS_PER_SITE)
    for _ in range(want_clicks):
        if time.time() - started > cfg.MAX_STAY_PER_SITE_S:
            outcome.notes.append("达到单站时长上限，提前结束")
            break
        if _click_one_link(page, context, site.url, outcome):
            outcome.clicks += 1
        else:
            break
        # 点完回到首页后再滚一点，像人一样继续浏览
        outcome.scrolls += human.human_scroll(page, rounds=random.randint(1, 3))
        human.human_pause(page, 1.0, 3.0)

    # ⑥ 补足「目标停留时长」（C222：每站 30~60 秒）。
    #    用「分段停顿 + 偶尔再滚一轮」把剩余时间消化掉 —— 时间由真实动作填充，
    #    比一次性 sleep 更接近人；已经超时（站点慢 / 点击多）就不再补。
    remain = target_stay - (time.time() - started)
    while remain > 1.5:
        chunk = min(remain, random.uniform(4.0, 12.0))
        human.human_pause(page, chunk * 0.55, chunk)
        if random.random() < 0.5:
            outcome.scrolls += human.human_scroll(page, rounds=1)
        remain = target_stay - (time.time() - started)
    if remain < -5:
        outcome.notes.append(f"停留 {time.time() - started:.0f}s 超目标 {target_stay:.0f}s")

    human.human_pause(page, *cfg.PAUSE_BEFORE_LEAVE)

    after = cookie_snapshot(context)
    outcome.cookies_after = after["total"]
    outcome.domains_after = len(after["domains"])
    outcome.new_domains = sorted(after["domains"] - before["domains"])[:20]
    outcome.ok = True
    outcome.seconds = time.time() - started
    return outcome
