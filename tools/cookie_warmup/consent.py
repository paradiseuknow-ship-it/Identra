"""
cookie_warmup / consent.py —— Cookie 同意弹窗（CMP）处理。

为什么必须处理：欧盟/英国站点在用户未同意前**不会写入任何非必要 cookie**
（analytics / ads / 身份图谱）。不点同意就访问德国站，拿到的只有一个必要的
session cookie —— 等于这趟白跑。这是「欧洲出口环境」最容易踩空的一步。

为什么不能只查主文档（本版关键修正）：
    主流 CMP 有相当一部分跑在**跨域 iframe** 里（Sourcepoint → sp-prod.net、
    Google → consent.google.com、TrustArc、部分 OneTrust 部署）。
    只在 page.locator() 上找，遇到这类站会一直判「无弹窗」，然后什么都不写。
    所以本模块遍历 page.frames（含跨域 iframe）逐帧嗅探。

实现上用「一次 evaluate 嗅探 + 一次拟人点击」两段式，而不是几十个 locator.count()：
    8 个 frame × 20 个选择器 = 160 次 CDP 往返（≈5-10s），一次嗅探 < 0.5s。

约定：**只点「全部同意」**。刻意不点「仅必要 / 拒绝」—— 那等于让这趟浏览白跑。
只出现「Manage settings」而没有直接同意按钮时，本模块不硬点（那会开出二级弹窗，
反而制造异常行为），只记一条 note 交给上层。
"""

from __future__ import annotations

import re
from typing import List, Optional

import human

# ---------------------------------------------------------------------------
# ① 已知 CMP 的稳定选择器（按命中率排序；加新 CMP 就往这里加）
# ---------------------------------------------------------------------------
KNOWN_SELECTORS: List[str] = [
    "#onetrust-accept-btn-handler",                       # OneTrust
    "#accept-recommended-btn-handler",
    "button.sp_choice_type_11",                           # Sourcepoint "Accept all"
    "button[title='Accept all']",
    "#didomi-notice-agree-button",                        # Didomi
    "button#didomi-notice-agree-button",
    "button[data-testid='uc-accept-all-button']",         # Usercentrics（shadow DOM，靠 locator 穿透）
    "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",   # Cookiebot
    "#CybotCookiebotDialogBodyButtonAccept",
    ".qc-cmp2-summary-buttons button[mode='primary']",    # Quantcast
    "#truste-consent-button",                             # TrustArc
    "#truste-consent-required",
    "button[data-cmp-action='accept']",                    # consentmanager
    "#sp-cc-accept",                                      # Amazon（input[type=submit]）
    "input#sp-cc-accept",
    "button[aria-label*='Accept all' i]",
    "button[aria-label*='Alle akzeptieren' i]",
    "#cmpbntyestxt",
    ".cc-btn.cc-allow",                                    # 自研/老式 CMP
    "a.cc-btn.cc-dismiss",
]

# 只在主文档用 locator 兜底试的（shadow DOM 穿透案例）
SHADOW_SELECTORS: List[str] = [
    "button[data-testid='uc-accept-all-button']",
    "#usercentrics-root button[data-testid='uc-accept-all-button']",
]

# ---------------------------------------------------------------------------
# ② 文本兜底（多语言）。顺序＝优先级。
# ---------------------------------------------------------------------------
TEXT_PATTERNS: List[str] = [
    r"accept all( cookies)?",
    r"accept all and continue",
    r"i accept",
    r"allow all",
    r"agree to all",
    # C222：美式站常见按钮就是单一 "Agree"——用锚点限定，避免点中「Agree to terms」
    # 这种会跳到条款页的链接。
    r"^agree$",
    r"^(got it|ok)$",
    # 德语
    r"alle akzeptieren",
    r"alle cookies akzeptieren",
    r"^akzeptieren$",
    r"einverstanden",
    r"zustimmen",
    r"alle zulassen",
    # 法语 / 西语 / 意语 / 荷语
    r"tout accepter",
    r"accepter tout",
    r"^accepter$",
    r"j'accepte",
    r"aceptar todo",
    r"accetta tutto",
    r"accetto tutti",
    r"^accetto$",
    r"alles accepteren",
    # 中文
    r"全部接受",
    r"同意全部",
]

MANAGE_HINTS = re.compile(
    r"(manage (settings|options|preferences|cookies)|cookie[- ]?einstellungen|"
    r"einstellungen verwalten|datenschutz[- ]?einstellungen|privatsph[aä]re[- ]?einstellungen|"
    r"cookie settings|privacy settings|param[eè]tres (des cookies|de confidentialit[eé])|"
    r"personalizar (cookies|opciones)|impostazioni (cookie|privacy)|cookie-instellingen)",
    re.I,
)
# 注：不要用裸 "einstellungen" —— 德语站底部几乎都有个「Einstellungen」链接，
# 会把「根本没弹窗」误报成「有弹窗只有 Manage 入口」。

# 一次往返嗅探所有已知选择器（返回第一个「可见」的 selector）
FIND_SELECTOR_JS = """(sels) => {
  for (const s of sels) {
    let el = null;
    try { el = document.querySelector(s); } catch (e) { continue; }
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    const st = window.getComputedStyle(el);
    if (st && (st.display === 'none' || st.visibility === 'hidden')) continue;
    return s;
  }
  return null;
}"""

# 一次往返嗅探文本按钮：找到就打个临时标记，交给上层用拟人点击
FIND_TEXT_JS = """(pats) => {
  const nodes = Array.from(document.querySelectorAll(
    'button, [role=button], a, input[type=button], input[type=submit]'));
  for (const p of pats) {
    let re;
    try { re = new RegExp(p, 'i'); } catch (e) { continue; }
    for (const n of nodes) {
      // input 类按钮的文字在 value 上（Amazon 的 #sp-cc-accept 就是这种）
      const raw = (n.innerText || n.textContent || n.value || '');
      const t = String(raw).replace(/\\s+/g, ' ').trim();
      if (!t || t.length > 60) continue;
      if (!re.test(t)) continue;
      const r = n.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      const st = window.getComputedStyle(n);
      if (st && (st.display === 'none' || st.visibility === 'hidden')) continue;
      n.setAttribute('data-cw-consent', p);
      return p;
    }
  }
  return null;
}"""


def _frames(page) -> list:
    """全部 frame（含跨域 iframe）—— 漏掉 iframe 就等于漏掉一半的 CMP。"""
    try:
        return list(page.frames)
    except Exception:
        try:
            return [page.main_frame]
        except Exception:
            return []


def _click_in_frame(page, handle) -> bool:
    """用拟人点击点一个 ElementHandle（失败不抛）。"""
    if handle is None:
        return False
    try:
        return human.human_click_handle(page, handle)
    except Exception:
        return False


def _probe_and_click(page, note: list) -> bool:
    """在全部 frame 里嗅探一次并尝试点击同意按钮。命中返回 True。"""
    for frame in _frames(page):
        # ---- A. 已知 CMP 选择器（一次往返嗅探）----
        try:
            sel = frame.evaluate(FIND_SELECTOR_JS, KNOWN_SELECTORS)
        except Exception:
            sel = None
        if sel:
            try:
                loc = frame.locator(sel).first
                if loc.count() > 0 and loc.is_visible(timeout=500):
                    if _click_in_frame(page, loc.element_handle()):
                        note.append(f"consent: 命中选择器 {sel}")
                        return True
            except Exception:
                pass

        # ---- B. 文本按钮（一次往返嗅探 + 标记）----
        try:
            pat = frame.evaluate(FIND_TEXT_JS, TEXT_PATTERNS)
        except Exception:
            pat = None
        if pat:
            try:
                handle = frame.query_selector("[data-cw-consent]")
                if handle is not None and _click_in_frame(page, handle):
                    note.append(f"consent: 命中文本按钮 /{pat}/")
                    return True
            except Exception:
                pass

    # ---- C. shadow DOM 兜底（只在主文档，locator 会自动穿透 open shadow root）----
    for sel in SHADOW_SELECTORS:
        try:
            loc = page.locator(sel).first
            if loc.count() > 0 and loc.is_visible(timeout=500):
                if _click_in_frame(page, loc.element_handle()):
                    note.append(f"consent: 命中选择器(shadow) {sel}")
                    return True
        except Exception:
            continue
    return False


def accept_consent(page, wait_s: float = 1.5, max_attempts: int = 3,
                   note: Optional[list] = None, verbose_fail: bool = True) -> bool:
    """尝试点掉「全部同意」。

    返回 True=已点击；False=没弹窗 / 没找到 / 只有 Manage 类入口。
    note（若传入 list）追加人类可读原因，便于报告里区分「无弹窗」与「有弹窗但点不到」。
    verbose_fail：是否在失败时写「未发现同意弹窗」。第一次快试传 False —— 那时弹窗
    未出现是常态，写进报告会造成「说没弹窗、后面又点到了」的矛盾记录。
    """
    note = note if note is not None else []
    page.wait_for_timeout(int(wait_s * 1000))   # CMP 脚本普遍延迟注入

    for attempt in range(max_attempts):
        if _probe_and_click(page, note):
            page.wait_for_timeout(1200)
            try:
                page.wait_for_load_state("domcontentloaded", timeout=5000)
            except Exception:
                pass
            return True
        if attempt < max_attempts - 1:
            page.wait_for_timeout(900)

    if not verbose_fail:
        return False
    try:
        body_text = page.inner_text("body", timeout=2000)[:4000]
    except Exception:
        body_text = ""
    if body_text and MANAGE_HINTS.search(body_text):
        note.append("consent: 有弹窗但只有 Manage/Settings 类入口，未强行二级操作")
    else:
        note.append("consent: 未发现同意弹窗")
    return False
