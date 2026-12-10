"""
cookie_warmup / main.py —— 入口：启动环境 → 接管 CDP → 拟人化浏览 → 沉淀 Cookie → 报告。

用法（在 tools/cookie_warmup 目录下）：
    python main.py                                   # 用 config.py 里的默认值
    python main.py --profile p_xxx --sites 4
    python main.py --adapter adspower --api-url http://127.0.0.1:50325 --profile k1abc
    python main.py --close-after                     # 结束后关闭浏览器
    python main.py --locale intl --seed 42           # 强制国际站 / 可复现调试

设计取舍：
    · 任务结束**默认保持浏览器打开**：cookie 需要随会话正常落盘，且用户可能还要接着用；
      CDP 只是「断开观察」，不是「关掉窗口」。
    · 全程只操作「本次任务自建的标签页」，结束时关掉它 —— 不在用户窗口留垃圾标签。
    · 任何单站失败只跳过；只有「启动/接管」这种结构性失败才以非零码退出。
"""

from __future__ import annotations

import argparse
import json
import os
import random
import sys
import time
from datetime import datetime
from typing import Any, Dict, List, Optional

import adapters
import browser as browser_mod
import config as cfg
import sites as sites_mod
import warmup
from playwright.sync_api import sync_playwright

# 关掉浏览器这行的直觉要反过来：connect_over_cdp 的 browser.close() 会**真的关闭**浏览器。
# 所以本文件里没有任何 br.close() 调用；需要关浏览器时走上层 adapter.stop()。


def _setup_stdio() -> None:
    """Windows 控制台默认 GBK，直接打印中文/符号会 UnicodeEncodeError。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            enc = (stream.encoding or "").lower().replace("-", "")
            if enc and enc != "utf8":
                stream.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:
            pass


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="在现有指纹浏览器环境里拟人化浏览高权重站点，沉淀真实 Cookie",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("--adapter", default=cfg.ADAPTER, help="identra / adspower / bitbrowser / custom")
    p.add_argument("--api-url", default=cfg.API_URL, help="指纹浏览器本地 API 根地址")
    p.add_argument("--profile", default=cfg.PROFILE_ID, help="要预热的环境 ID")
    p.add_argument("--api-key", default=cfg.API_KEY, help="Identra token 模式下必填")
    p.add_argument("--cdp-port", type=int, default=cfg.CDP_PORT, help="Identra 用：CDP 调试端口")
    # C240：这个环境应当对外呈现的时区（由调用方按 profile 指纹传入，如 Europe/Berlin）。
    # 为什么必须显式传：接管浏览器时，Playwright 自己会发一次 Emulation.setTimezoneOverride，
    # 取的是**宿主系统时区**（Asia/Shanghai），把产品按出口 IP 设好的 Europe/Berlin 覆盖掉。
    # 结果＝预热期间页面时区=上海、出口 IP=德国，站点一眼看出矛盾；
    # 且「接管前后指纹自检」必然报 timezone 漂移（before 采在初始文档=上海，after 采在导航后=柏林）。
    # 传进来后本脚本会用 CDP 把时区覆写回正确值（后发覆盖 Playwright 那次）。
    p.add_argument("--timezone", default=None,
                   help="该环境应对外呈现的时区（如 Europe/Berlin）；给定则接管后强制覆写")
    p.add_argument("--sites", type=int, default=None, help="本轮访问站数（默认 3~4 随机）")
    # C240：达标续跑的批数上限。**默认 1 = 不续跑**（保持既有语义不变）；
    # 产品内自动预热传 3 —— 一批没达标就再补一批，最多 3 批（9 站）。
    # 为什么需要：站点产出差异极大（实测 wetter.com 一站 +127 cookie/+53 域名，
    # tagesschau 一站 +8/+2），固定 3 站常常离 100/30 还差很远，界面却写「预热完成」。
    p.add_argument("--max-batches", type=int, default=cfg.MAX_WARMUP_BATCHES,
                   help="最多跑几批（1=只跑一批；>1 时未达标会续跑，已访问过的站不再重复）")
    # C222：语区 → 国家池。旧值 de/intl/all 保留兼容（de⇒DE，intl/all⇒GLOBAL）。
    p.add_argument("--locale", default=cfg.LOCALE_GROUP,
                   choices=["auto", "DE", "FR", "US", "IT", "GLOBAL", "de", "intl", "all"],
                   help="站点国家池；auto=按出口 IP 归属国家自动选（未配置的国家回退 GLOBAL）")
    p.add_argument("--custom-sites", default=None, help="自定义站点池 JSON 文件路径")
    p.add_argument("--keep-open", dest="keep_open", action="store_true", default=cfg.KEEP_BROWSER_OPEN,
                   help="结束后保持浏览器打开（默认）")
    p.add_argument("--close-after", dest="keep_open", action="store_false",
                   help="结束后调用产品接口关闭浏览器")
    p.add_argument("--seed", default=cfg.RANDOM_SEED, help="随机种子（调试可复现）")
    p.add_argument("--shot", action="store_true", default=cfg.SCREENSHOT_EACH_SITE, help="每站截图")
    p.add_argument("--reuse-tab", action="store_true", default=cfg.REUSE_FIRST_TAB,
                   help="复用启动落地页那个标签（默认另开专用标签）")
    # C221：给「产品内自动预热」用的机器可读出口。服务端 spawn 本脚本后读这个文件，
    # 把结论渲染成结果页与前端提示；人肉跑时不传，行为与之前完全一致。
    p.add_argument("--json-out", default=None,
                   help="额外把汇总报告写一份到这个绝对路径（供调用方程序化读取）")
    # C222：智能跳过（环境已成熟就不再访问任何站点）。--force 用于环境重置 / 长期闲置唤醒，
    # 或明确想再补一轮 Cookie 的场景。
    p.add_argument("--force", action="store_true",
                   help="忽略「Cookie/域名已达标」检查，强制执行一次预热")
    return p.parse_args()


def weighted_sample(pool: List[sites_mod.Site], k: int) -> List[sites_mod.Site]:
    """按 weight 无放回抽样（大站更容易被选中，但不排除小站）。"""
    items = list(pool)
    picked: List[sites_mod.Site] = []
    while items and len(picked) < k:
        total = sum(max(s.weight, 0.01) for s in items)
        r = random.uniform(0, total)
        acc = 0.0
        for i, s in enumerate(items):
            acc += max(s.weight, 0.01)
            if r <= acc:
                picked.append(items.pop(i))
                break
    return picked


# C240：CDP session 必须保持引用 —— Playwright 不会自动 detach，但对象被回收后
# emulation override 可能随之失效（override 随 DevTools session 存活）。
_CDP_SESSIONS: List[Any] = []


def apply_timezone_override(page, tz: Optional[str]) -> bool:
    """接管后把页面时区强制覆写回该环境的正确值（出口 IP 所在时区）。

    C240 根因：Playwright 接管（connectOverCDP）时会对新建页面发一次
    Emulation.setTimezoneOverride，取的是**宿主系统时区**（Asia/Shanghai），
    把产品按出口 IP 设好的 Europe/Berlin 覆盖掉 ⇒
      · 预热期间页面时区=上海、出口 IP=德国 ⇒ 站点可直接看出时区/IP 不符；
      · 「接管前后指纹自检」必然报 timezone 漂移（before 采在初始文档=上海，
        after 采在导航后的新文档=柏林）——这是**假漂移**，但背后那个不一致是真的。
    这里在采样与浏览之前再发一次正确值（后发覆盖前发）。

    注意：**不要 detach** —— CDP 的 emulation override 随 DevTools session 存活。
    """
    if not tz:
        return False
    try:
        cdp = page.context.new_cdp_session(page)
        cdp.send("Emulation.setTimezoneOverride", {"timezoneId": tz})
        _CDP_SESSIONS.append(cdp)   # 保持引用，别被回收
        return True
    except Exception as e:  # noqa: BLE001 —— 覆写失败只降级，不该中断预热
        print(f"[warn] 时区覆写失败（{tz}）：{type(e).__name__}: {e}")
        return False


def resolve_group(locale: str, launch_meta: Dict[str, Any]) -> str:
    """auto：按环境的出口国家/语言选语区（德国出口访问德系站更自洽）。

    C222：返回值改为**国家码**（DE/FR/US/IT/GLOBAL），语区概念并入国家池。
    """
    summary = launch_meta.get("launchSummary") or {}
    cc = str(summary.get("countryCode") or "").upper()
    lang = str((summary.get("autoAligned") or {}).get("language") or "").lower()

    explicit = str(locale or "auto").upper()
    if explicit in ("DE", "FR", "US", "IT", "GLOBAL", "GB", "ES", "JP"):
        return explicit
    if explicit in ("INTL", "ALL"):     # 旧参数值：没有国家概念，统一落 GLOBAL
        return "GLOBAL"
    if cc:
        return cc
    # 没有 countryCode 时退一步看语言（有些产品只回传 language）
    if lang.startswith("de"):
        return "DE"
    if lang.startswith("fr"):
        return "FR"
    if lang.startswith("it"):
        return "IT"
    if lang.startswith("en"):
        # 英语无法区分 GB/US，交给调用方决定；这里给 GLOBAL 更安全
        return "GLOBAL"
    return "GLOBAL"


def _fmt_env(meta: Dict[str, Any]) -> List[str]:
    """把启动接口回传的环境状态整理成几行中文（不同产品字段不同，缺失就跳过）。"""
    lines: List[str] = []
    summary = meta.get("launchSummary") or {}
    health = meta.get("envHealth") or {}
    if summary:
        parts = [str(summary.get("ip") or "?"), str(summary.get("ipType") or "?")]
        if summary.get("isp"):
            parts.append(str(summary["isp"]))
        loc = " / ".join(str(x) for x in (summary.get("country"), summary.get("city")) if x)
        if loc:
            parts.append(loc)
        lines.append("出口环境：" + " · ".join(parts))
        aligned = summary.get("autoAligned") or {}
        ok_items = [k for k in ("timezone", "language", "geolocation") if aligned.get(k)]
        if ok_items:
            lines.append("自动对齐：" + "、".join(ok_items))
    if health:
        status = health.get("status") or ("PASS" if health.get("pass") else "WARNING")
        warns = [r for r in (health.get("results") or []) if isinstance(r, dict) and not r.get("ok")]
        lines.append(f"环境体检：{status}" + (f"（{len(warns)} 项警告）" if warns else "（无警告）"))
    return lines


def _print_row(o: warmup.SiteOutcome) -> None:
    flag = "OK  " if o.ok else "FAIL"
    delta = o.cookies_after - o.cookies_before
    sign = "+" if delta >= 0 else ""
    print(
        f"  [{flag}] {o.name:<22} {o.seconds:6.1f}s  滚动{o.scrolls:<2} 点击{o.clicks:<2} "
        f"同意{'Y' if o.consent else 'N'}  cookie {o.cookies_before}→{o.cookies_after} "
        f"({sign}{delta}) 域名 {o.domains_before}→{o.domains_after}"
    )
    for n in o.notes[:3]:
        print(f"           · {n}")
    if not o.ok and o.reason:
        print(f"           ! {o.reason}")


def _fp_drift(before: Dict[str, Any], after: Dict[str, Any]) -> Dict[str, List[str]]:
    keys = ("ua", "webdriver", "language", "platform", "timezone")
    diff = {}
    for k in keys:
        a, b = before.get(k), after.get(k)
        if a is not None and b is not None and a != b:
            diff[k] = [str(a), str(b)]
    return diff


def main() -> int:
    _setup_stdio()
    args = parse_args()
    if args.seed:
        try:
            random.seed(int(args.seed))
        except ValueError:
            pass

    os.makedirs(cfg.LOG_DIR, exist_ok=True)
    started_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print("=" * 92)
    print("Cookie 预热：在现有指纹环境里拟人化浏览 → 沉淀真实 Cookie")
    print(f"启动时间 {started_at} | 适配器 {args.adapter} | 环境 {args.profile}")
    print("=" * 92)

    # ---------- 1. 让指纹浏览器启动环境（注入指纹 + 走代理），并开 CDP 端口 ----------
    adapter = adapters.build_adapter(
        args.adapter, args.api_url, args.profile, args.api_key,
        template={
            "start_method": cfg.CUSTOM_START_METHOD,
            "start_path": cfg.CUSTOM_START_PATH,
            "start_body": cfg.CUSTOM_START_BODY,
            "start_query": cfg.CUSTOM_START_QUERY,
            "ws_path": cfg.CUSTOM_WS_JSON_PATH,
            "stop_method": cfg.CUSTOM_STOP_METHOD,
            "stop_path": cfg.CUSTOM_STOP_PATH,
            "stop_body": cfg.CUSTOM_STOP_BODY,
        },
    )
    t0 = time.time()
    cdp = None
    # 启动重试：实测（2026-11-26）偶发 500 —— 上一条 CDP 连接刚断开 / Chrome 进程尚未完全
    # 退出时，launchPersistentContext 会因 userDataDir 单例锁失败；稍等重试即可成功。
    # 注意：重试只针对 AdapterError，且每次都打印原因 —— 不把真错误（代理不通/环境不存在）
    # 伪装成成功。
    start_retries = 2
    last_err = None
    for attempt in range(start_retries + 1):
        try:
            cdp = adapter.start(cdp_port=args.cdp_port)
            break
        except adapters.AdapterError as e:
            last_err = e
            if attempt < start_retries:
                print(f"\n[启动重试 {attempt + 1}/{start_retries}] {str(e)[:200]}")
                time.sleep(4)
    if cdp is None:
        print(f"\n[启动失败] {last_err}")   # 结构性失败：直接退出，不冒充成功
        return 2
    print(f"\n环境已启动（{time.time() - t0:.1f}s）  CDP: {cdp.ws_url}")
    for line in _fmt_env(adapter.launch_meta):
        print("  " + line)
    if adapter.launch_meta.get("proxySwitched"):
        print("  注：本次因代理配置变更自动重建了会话")

    outcomes: List[warmup.SiteOutcome] = []
    fp_before: Dict[str, Any] = {}
    fp_after: Dict[str, Any] = {}
    tz_applied = False
    batches_run = 0     # C240：实际跑了几批（达标续跑）
    saturated = False   # C240：是否因新增域名枯竭而提前停
    snap_before: Dict[str, Any] = {}
    snap_after: Dict[str, Any] = {}
    # C222：成熟度判定结果 + 「是否因成熟而跳过」——报告与产品侧都靠这两个字段
    # 区分「跑完 0 站」与「本来就该跳过」。
    mature_check: Dict[str, Any] = {}
    skipped_mature = False
    # C256：首启就绪门的结果（空 = 本次没走到正式浏览）。写进报告，供事后归因：
    # 「就绪探测失败」和「就绪了但个别站超时」是两种完全不同的事，不能都写成「代理不可达」。
    ready_gate: Dict[str, Any] = {}
    # 选站只在「不跳过」的分支里发生；报告里要引用，所以先占位（None = 本次未选站）
    country: Optional[str] = None
    want_country: Optional[str] = None
    exit_code = 0

    try:
        # ---------- 2. 接管（不破坏指纹：连的是已在跑的实例） ----------
        with sync_playwright() as pw:
            br = browser_mod.connect_with_retry(pw, cdp.ws_url)
            version = getattr(br, "version", "?")
            ctx = browser_mod.pick_context(br)
            print(f"\n已接管浏览器 Chrome/{version}（contexts={len(br.contexts)}）—— 指纹与代理沿用启动时的配置")
            page, page_created = browser_mod.open_work_page(ctx, reuse_first=args.reuse_tab)
            # C240：先纠正时区，再采样 —— 否则 before 会采到 Playwright 覆盖出来的
            # 宿主系统时区（Asia/Shanghai），把「页面时区与出口 IP 不符」这个真问题
            # 伪装成一次「指纹漂移」。
            tz_applied = apply_timezone_override(page, args.timezone)
            if args.timezone:
                print(f"时区覆写：{args.timezone} · {'已生效' if tz_applied else '失败（继续但不修正）'}")
            fp_before = browser_mod.fingerprint_snapshot(page)
            snap_before = warmup.cookie_snapshot(ctx)
            print(f"任务前 Cookie：{snap_before['total']} 条 / {len(snap_before['domains'])} 个域名")

            # ---------- 2.5 智能跳过：环境已成熟就不再访问任何站点（C222）----------
            # 判定只看「已有的真实痕迹」：Cookie 总数 + 覆盖域名数。
            # 为什么必须先判再访问：重复预热既浪费代理流量，更会因为「同一环境反复访问同一批站」
            # 形成机械规律 —— 那是风险信号，不是收益。
            th = sites_mod.thresholds()
            cookie_total = snap_before["total"]
            domain_total = len(snap_before["domains"])
            # 判定收敛到 sites.is_mature（纯函数）：阈值与 force 语义只在一处实现，
            # 离线断言才能对「99/100、29/30、force」这些边界给出结论。
            verdict = sites_mod.is_mature(cookie_total, domain_total, force=bool(args.force), th=th)
            mature = verdict["mature"]
            mature_check = verdict
            skipped_mature = verdict["skip"]
            # 出口国家池在任何分支都要解析：跳过时报告也要能说明「本该走哪个池」，
            # 否则结果页的「站点池国家」是空的，用户无法判断这次为什么没动这个环境。
            want_country = resolve_group(args.locale, adapter.launch_meta)
            country, pool = sites_mod.country_sites(want_country)
            if args.custom_sites:
                pool = sites_mod.load_sites(country, args.custom_sites)
            if skipped_mature:
                print(
                    f"\n✅ 当前环境已有足够 Cookie（当前总数：{cookie_total} 个，域名：{domain_total} 个），"
                    "无需重复预热，已自动跳过"
                )
                print(f"   站点池：{country}（请求 {want_country}）· 本轮 0 站，未访问任何网站")
                print("   如需强制预热（环境重置 / 长期闲置唤醒）：加 --force")
            else:
                if mature and args.force:
                    print(f"\n⚠️ 环境已成熟（{cookie_total} 条 / {domain_total} 域名），但指定了 --force ⇒ 强制执行预热")
                # ---------- 3~4. 选站 + 逐站浏览（按批次；未达标可续跑）----------
                # C240：旧实现是「抽 n 个站 → 跑完就结束」，而站点产出差异极大
                # （实测 wetter.com 一站 +127 cookie/+53 域名；tagesschau 一站 +8/+2），
                # 于是常常 3 站跑完离 100/30 还差很远，界面却写「Cookie 预热完成」。
                # 现在：一批跑完重数，未达标且仍有增量就再补一批（**排除已访问过的站** ——
                # 同一环境反复访问同一批站会形成机械规律，是风险信号而不是收益）；
                # 增量枯竭（新增域名 < 2）判定「该池已饱和」提前停；批数上限兜底。
                visited_urls: set = set()
                batch = 0
                batches_run = 0
                saturated = False
                max_batches = max(1, int(args.max_batches or 1))
                prev_domains = domain_total
                while True:
                    batch += 1
                    n = args.sites if args.sites else random.randint(*cfg.SITES_PER_RUN)
                    chosen = sites_mod.pick_sites(pool, n, exclude=visited_urls)
                    if not chosen:
                        if batch > 1:
                            print("\n（站点池里已无可用的新站 ⇒ 停止续跑）")
                        break
                    cat_stat = "、".join(
                        f"{c}={sum(1 for s in chosen if s.category == c)}" for c in ("news", "shop", "tool")
                    )
                    print(f"国家池 {country}（请求 {want_country}）| 第 {batch}/{max_batches} 批 {len(chosen)} 站："
                          + "、".join(f"{s.name}[{s.category}]" for s in chosen))
                    print(f"  类别覆盖 {cat_stat}")
                    if country != str(want_country).upper():
                        print(f"  注：{want_country} 未配置站点池，已回退 GLOBAL")

                    # ---------- 3.5 首启就绪门（C256） ----------
                    # 只在第一次正式浏览前做。用它挡掉「全新 profile 首启后约 90s 内
                    # 浏览器拿不到任何响应」这段窗口 —— 否则 3 站会各撞 30s 超时，
                    # 报告还会写成「代理不可达」，把用户引到「换 IP」的错误方向。
                    if not ready_gate:
                        probe_url = chosen[0].url
                        print(f"\n网络就绪探测：{probe_url}")
                        print("  （全新环境首启时浏览器可能有一段不可用窗口；先探测可通，再开始计时）")

                        def _on_wait(waited, tries, err):
                            print(f"  等待浏览器网络就绪… 已等 {waited:.0f}s（第 {tries} 次失败：{err}）")

                        ready_gate = warmup.wait_network_ready(page, probe_url, on_wait=_on_wait)
                        if ready_gate["ok"]:
                            print(f"  就绪：{ready_gate['waitedS']}s / {ready_gate['tries']} 次探测 ⇒ 开始正式浏览")
                        else:
                            print(
                                f"  ⚠ 未就绪：已等 {ready_gate['waitedS']}s / {ready_gate['tries']} 次探测，"
                                f"最近错误 {ready_gate['lastError']}"
                            )
                            print("    仍会继续尝试浏览，但本批大概率全失败；这只说明「此刻浏览器拿不到响应」，"
                                  "不是「出口 IP 坏了」的证据。")

                    # ---------- 4. 逐站浏览（本批） ----------
                    for idx, site in enumerate(chosen, 1):
                        print(f"\n(第{batch}批 {idx}/{len(chosen)}) {site.name} → {site.url}")
                        t1 = time.time()
                        try:
                            outcome = warmup.browse_site(page, ctx, site)
                        except Exception as e:  # noqa: BLE001 —— 双保险：任何意外都只影响本单
                            outcome = warmup.SiteOutcome(name=site.name, url=site.url, group=site.group,
                                                         ok=False, reason=f"未预期异常: {type(e).__name__}: {e}")
                        outcomes.append(outcome)
                        visited_urls.add(site.url)
                        _print_row(outcome)
                        if args.shot and outcome.ok:
                            try:
                                path = os.path.join(cfg.LOG_DIR, f"shot_{idx:02d}_{int(t1)}.png")
                                page.screenshot(path=path)
                                print(f"           截图 {os.path.basename(path)}")
                            except Exception:
                                pass
                    batches_run = batch

                    # 护栏①：本批一个站都没成功 ⇒ 立即停（没有产出时继续续跑只是白烧代理流量）。
                    # C256：归因必须看证据 —— 旧文案一律写「代理不可达」，而实测显示同一出口 IP
                    # 换个时间/换个已有 profile 就 3/3 站可达；真正常见的成因是首启不可用窗口。
                    # 现在按「就绪探测过没过」分两档说，并明确标注这不是「IP 坏了」的证据。
                    if not any(o.ok for o in outcomes[-len(chosen):] if o):
                        gate = ready_gate or {}
                        if gate.get("ok"):
                            print("  → 本批 0 站成功（就绪探测已通过，但本批每站仍导航失败）⇒ 停止续跑")
                            print("    诊断：探测时刻网络是通的 ⇒ 更像站点级拦截/拥塞，不是「出口 IP 全不可用」。")
                        else:
                            print(f"  → 本批 0 站成功（就绪探测也未通过：等 {gate.get('waitedS', '?')}s / "
                                  f"{gate.get('tries', '?')} 次仍无响应）⇒ 停止续跑")
                            print("    诊断：浏览器在这一时段拿不到任何响应（首启窗口 / 上游拥塞），"
                                  "不代表该 IP 永久不可用 —— 先重试一次再考虑换 IP。")
                        break
                    # 护栏②：累计访问站点数封顶（防止任何异常情况下的无限访问）。
                    if len(visited_urls) >= 12:
                        print("  → 累计访问站点数已达上限（12）⇒ 停止续跑")
                        break

                    if batch >= max_batches:
                        break
                    # 本批之后重数：达标就停；没有增量就停（该池已饱和）
                    snap_mid = warmup.cookie_snapshot(ctx)
                    dom_mid = len(snap_mid["domains"])
                    v_mid = sites_mod.is_mature(snap_mid["total"], dom_mid, force=True, th=th)
                    if v_mid["mature"]:
                        print(f"\n  → 本批后：{snap_mid['total']} 条 / {dom_mid} 域名 · 已达标 ✓ 停止续跑")
                        break
                    need_c = max(0, th["cookies"] - snap_mid["total"])
                    need_d = max(0, th["domains"] - dom_mid)
                    print(f"\n  → 本批后：{snap_mid['total']} 条 / {dom_mid} 域名 · 还差 {need_c} 条 cookie / {need_d} 个域名")
                    if dom_mid - prev_domains < 2:
                        print("  → 新增域名已枯竭（该国家池接近饱和）⇒ 停止续跑")
                        saturated = True
                        break
                    prev_domains = dom_mid

                # ---------- 5. 收尾：读最终状态，关掉任务专用标签页 ----------
                fp_after = browser_mod.fingerprint_snapshot(page)
                snap_after = warmup.cookie_snapshot(ctx)
                if page_created:
                    try:
                        page.close()
                    except Exception:
                        pass
                # 注意：不调用 br.close()（那会关掉用户的浏览器）
    except browser_mod.AttachError as e:
        print(f"\n[接管失败] {e}")
        exit_code = 2
    except KeyboardInterrupt:
        print("\n[中断] 已停止浏览（浏览器保持原状）")
        exit_code = 130

    # ---------- 6. 可选：关闭浏览器 ----------
    if not args.keep_open:
        try:
            adapter.stop()
            print("\n已按 --close-after 关闭浏览器（Cookie 已写入 profile 目录，不会丢）")
        except Exception as e:
            print(f"\n[关闭失败] {e}")

    # ---------- 7. 汇总 + 报告 ----------
    ok_count = sum(1 for o in outcomes if o.ok)
    # C222：因成熟而跳过时，after 就应当等于 before —— 否则报告会显示「Cookie 归零」，
    # 让调用方（产品侧）误判成「环境被破坏」。
    if skipped_mature and snap_before and not snap_after:
        snap_after = dict(snap_before)
    drift = _fp_drift(fp_before, fp_after)
    # C240：结束时的成熟度判定（是否真的达标）+ 跑了几批 + 是否因饱和而停。
    # 有了它，调用方才能区分「跑完配额」与「真的养到位了」—— 旧实现两者都叫「完成」，
    # 于是用户看到「3/3 站成功」却只有 36 条 cookie，以为是自己操作有问题。
    mature_after = sites_mod.is_mature(
        snap_after.get("total", 0), len(snap_after.get("domains", set())), force=True, th=th)
    if skipped_mature:
        mature_after = dict(mature_after)
        mature_after["mature"] = True
        mature_after["skipped"] = True
    new_cookie_total = snap_after.get("total", 0) - snap_before.get("total", 0)
    new_domains = sorted(snap_after.get("domains", set()) - snap_before.get("domains", set()))

    print("\n" + "=" * 92)
    if skipped_mature:
        print(f"结果：已成熟，本次未访问任何站点（{len(outcomes)} 站）；如需强制：--force")
    else:
        print(f"完成：{ok_count}/{len(outcomes)} 站成功")
        if ready_gate and not ready_gate.get("ok"):
            print(f"注：正式浏览前的就绪探测未通过（等 {ready_gate.get('waitedS')}s / "
                  f"{ready_gate.get('tries')} 次，最近 {ready_gate.get('lastError')}）")
            print("    ⇒ 本批失败属于「浏览器此刻拿不到任何响应」（首启窗口 / 上游拥塞）。")
            print("    ⇒ 请稍后重试一次再判断出口是否可用；不要据此认定 IP 不可用。")
    if snap_after:
        print(f"Cookie：{snap_before.get('total', 0)} → {snap_after.get('total', 0)}"
              f"（净增 {new_cookie_total}）｜域名：{len(snap_before.get('domains', set()))} → "
              f"{len(snap_after.get('domains', set()))}（新域名 {len(new_domains)}）")
    if new_domains:
        print("新增域名（前 15）：" + "、".join(new_domains[:15]))
    if skipped_mature:
        pass   # 没访问站点就不做指纹前后比对（after 本来就没采）
    elif drift:
        print("[警告] 指纹字段在接管前后不一致（应当为空，出现即说明环境被破坏）：")
        for k, (a, b) in drift.items():
            print(f"   {k}: {a}  →  {b}")
    else:
        print("指纹自检：接管前后一致（UA / 语言 / 时区 / platform / webdriver 均未漂移）")
    print("=" * 92)

    report = {
        "startedAt": started_at,
        "adapter": args.adapter,
        "profile": args.profile,
        "cdp": {"wsUrl": cdp.ws_url if cdp else None, "port": args.cdp_port},
        "localeGroup": resolve_group(args.locale, adapter.launch_meta),
        # C222：实际使用的国家池 / 成熟度判定 / 是否因成熟而跳过
        "country": country,
        "countryRequested": want_country,
        "matureCheck": mature_check,
        "skippedMature": skipped_mature,
        "force": bool(args.force),
        "env": adapter.launch_meta,
        "fingerprint": {"before": fp_before, "after": fp_after, "drift": drift,
                        # C240：记录是否纠正过时区，便于事后判断「自检报漂移」是真漂移还是采样问题
                        "timezoneApplied": bool(tz_applied),
                        "timezoneRequested": args.timezone},
        # C240：达标状态 + 批次 + 饱和标记 —— 调用方据此显示「已达标 / 还差多少」
        "matureAfter": mature_after,
        "batches": batches_run,
        "saturated": saturated,
        "cookies": {
            "before": snap_before.get("total", 0),
            "after": snap_after.get("total", 0),
            "domainsBefore": len(snap_before.get("domains", set())),
            "domainsAfter": len(snap_after.get("domains", set())),
            "newDomains": new_domains[:100],
        },
        "sites": [o.to_dict() for o in outcomes],
        # C256：首启就绪门结果（空对象 = 本次没走到正式浏览，例如成熟跳过）。
        # 事后归因靠它区分「浏览器此刻拿不到响应」与「个别站点超时」。
        "readyGate": ready_gate,
        "keepOpen": args.keep_open,
    }
    report_path = os.path.join(cfg.LOG_DIR, f"warmup_{datetime.now().strftime('%Y%m%d_%H%M%S')}.json")
    try:
        with open(report_path, "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
        print(f"报告：{report_path}")
    except Exception as e:
        print(f"[警告] 报告写入失败：{e}")

    # C221：调用方（产品服务端）要的机器可读副本。失败不提升为任务失败——
    # 浏览本身已经完成、Cookie 已经落盘，报告写不出来只是可观测性缺失。
    if args.json_out:
        try:
            out_abs = os.path.abspath(args.json_out)
            out_dir = os.path.dirname(out_abs)
            if out_dir:
                os.makedirs(out_dir, exist_ok=True)
            with open(out_abs, "w", encoding="utf-8") as f:
                json.dump(report, f, ensure_ascii=False, indent=2)
        except Exception as e:
            print(f"[警告] --json-out 写入失败：{e}")

    # C222：因环境成熟而跳过是**成功**结果（0 站访问是预期的），不能算失败
    if exit_code == 0 and ok_count == 0 and not skipped_mature:
        exit_code = 1
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
