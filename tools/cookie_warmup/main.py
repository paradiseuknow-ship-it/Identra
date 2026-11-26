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
from typing import Any, Dict, List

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
    p.add_argument("--sites", type=int, default=None, help="本轮访问站数（默认 3~5 随机）")
    p.add_argument("--locale", default=cfg.LOCALE_GROUP, choices=["auto", "de", "intl", "all"],
                   help="站点语区；auto=按出口国家推断")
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


def resolve_group(locale: str, launch_meta: Dict[str, Any]) -> str:
    """auto：按环境的出口国家/语言选语区（德国出口访问德系站更自洽）。"""
    if locale != "auto":
        return locale
    summary = launch_meta.get("launchSummary") or {}
    cc = str(summary.get("countryCode") or "").upper()
    lang = str((summary.get("autoAligned") or {}).get("language") or "").lower()
    if cc in ("DE", "AT", "CH") or lang.startswith("de"):
        return "de"
    return "intl"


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
    snap_before: Dict[str, Any] = {}
    snap_after: Dict[str, Any] = {}
    exit_code = 0

    try:
        # ---------- 2. 接管（不破坏指纹：连的是已在跑的实例） ----------
        with sync_playwright() as pw:
            br = browser_mod.connect_with_retry(pw, cdp.ws_url)
            version = getattr(br, "version", "?")
            ctx = browser_mod.pick_context(br)
            print(f"\n已接管浏览器 Chrome/{version}（contexts={len(br.contexts)}）—— 指纹与代理沿用启动时的配置")
            page, page_created = browser_mod.open_work_page(ctx, reuse_first=args.reuse_tab)
            fp_before = browser_mod.fingerprint_snapshot(page)
            snap_before = warmup.cookie_snapshot(ctx)
            print(f"任务前 Cookie：{snap_before['total']} 条 / {len(snap_before['domains'])} 个域名")

            # ---------- 3. 选站 ----------
            group = resolve_group(args.locale, adapter.launch_meta)
            pool = sites_mod.load_sites(group, args.custom_sites)
            n = args.sites if args.sites else random.randint(*cfg.SITES_PER_RUN)
            n = max(1, min(n, len(pool)))
            chosen = weighted_sample(pool, n)
            print(f"语区 {group} | 本轮 {len(chosen)} 个站点：" + "、".join(s.name for s in chosen))

            # ---------- 4. 逐站浏览 ----------
            for idx, site in enumerate(chosen, 1):
                print(f"\n({idx}/{len(chosen)}) {site.name} → {site.url}")
                t1 = time.time()
                try:
                    outcome = warmup.browse_site(page, ctx, site)
                except Exception as e:  # noqa: BLE001 —— 双保险：任何意外都只影响本单
                    outcome = warmup.SiteOutcome(name=site.name, url=site.url, group=site.group,
                                                 ok=False, reason=f"未预期异常: {type(e).__name__}: {e}")
                outcomes.append(outcome)
                _print_row(outcome)
                if args.shot and outcome.ok:
                    try:
                        path = os.path.join(cfg.LOG_DIR, f"shot_{idx:02d}_{int(t1)}.png")
                        page.screenshot(path=path)
                        print(f"           截图 {os.path.basename(path)}")
                    except Exception:
                        pass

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
    drift = _fp_drift(fp_before, fp_after)
    new_cookie_total = snap_after.get("total", 0) - snap_before.get("total", 0)
    new_domains = sorted(snap_after.get("domains", set()) - snap_before.get("domains", set()))

    print("\n" + "=" * 92)
    print(f"完成：{ok_count}/{len(outcomes)} 站成功")
    if snap_after:
        print(f"Cookie：{snap_before.get('total', 0)} → {snap_after.get('total', 0)}"
              f"（净增 {new_cookie_total}）｜域名：{len(snap_before.get('domains', set()))} → "
              f"{len(snap_after.get('domains', set()))}（新域名 {len(new_domains)}）")
    if new_domains:
        print("新增域名（前 15）：" + "、".join(new_domains[:15]))
    if drift:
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
        "env": adapter.launch_meta,
        "fingerprint": {"before": fp_before, "after": fp_after, "drift": drift},
        "cookies": {
            "before": snap_before.get("total", 0),
            "after": snap_after.get("total", 0),
            "domainsBefore": len(snap_before.get("domains", set())),
            "domainsAfter": len(snap_after.get("domains", set())),
            "newDomains": new_domains[:100],
        },
        "sites": [o.to_dict() for o in outcomes],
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

    if exit_code == 0 and ok_count == 0:
        exit_code = 1
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
