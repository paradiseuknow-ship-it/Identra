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

C237 修的是「点错元素 + 假成功」：
    Ouest-France 实测（法国站）——真正的按钮「Tout Accepter」在首屏 y≈1132，
    而正文深处 y≈15141 有个 44x44 的「OK」按钮。旧实现按 pattern 顺序取第一个
    命中，/^(got it|ok)$/ 排在法语规则之前 ⇒ 跑去点了那个看不见的 OK，弹窗纹丝
    不动，报告却写「已点同意 Cookie 弹窗」。历史上该站 10 次预热有 9 次记的都是
    /^(got it|ok)$/ —— 假成功是常态，不是偶发。
    两处根因：① 弱语义规则排在高置信规则前面；② 探测完全不看元素位置。
    修法：pattern 重排（高置信在前、^(got it|ok)$ 压到最后），候选按
    「是否在浮层内 + 是否在视口内」打分；并且**点击后复查**，弹窗没消失就不算成功。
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
# ② 文本兜底（多语言）。**顺序＝优先级，且顺序本身就是语义强弱的排序**。
# C237：以前 ^(got it|ok)$ 排在第 7 位，任何页面只要正文里有个「OK」按钮就会
# 被它抢走（Ouest-France 就是这么坏的）。语义最弱的规则必须压到最后。
# ---------------------------------------------------------------------------
TEXT_PATTERNS: List[str] = [
    # ── A. 明确的「全部同意」：看见就该点，最强信号
    r"accept all( cookies)?",
    r"accept all and continue",
    r"tout accepter",
    r"accepter tout",
    r"alle akzeptieren",
    r"alle cookies akzeptieren",
    r"alles accepteren",
    r"aceptar todo",
    r"accetta tutto",
    r"accetto tutti",
    r"allow all",
    r"agree to all",
    # ── B. 单语「同意/接受」（多为锚定式，避免点中「Agree to terms」这类链接）
    r"i accept",
    r"^accepter$",
    r"^j'accepte$",
    r"^akzeptieren$",
    r"^einverstanden$",
    r"^zustimmen$",
    r"^alle zulassen$",
    r"^accetto$",
    r"^agree$",
    # ── C. 兜底：语义最弱（"OK"/"Got it" 在正文里到处都是）
    #     只有在页面上找不到更明确的同意按钮时才轮得到它。
    r"^(got it|ok)$",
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

# 一次往返嗅探文本按钮：选出「最像同意按钮」的那一个并打临时标记。
#
# C237：旧实现只按 pattern 顺序取第一个命中，且**不看元素在页面什么位置**。
# Ouest-France 实测：真正的「Tout Accepter」在首屏 y=1132，而正文深处 y=15141
# 有个 44x44 的「OK」按钮先被 /^(got it|ok)$/ 命中 —— 于是产品跑去点了那个
# 看不见的 OK，弹窗纹丝不动，却在报告里写「已点同意 Cookie 弹窗」（假成功）。
# 修法：给候选打分，位置比 pattern 顺序更能区分「真按钮」和「正文里的巧合文字」。
#   +2 在 fixed/sticky 容器内（CMP 弹窗几乎都是浮层）
#   +1 在视口内（真实用户只能点看得见的）
# 排序：pattern 优先级优先，其次分数。这样法语站不会被英文弱规则抢走。
# 第二个参数 skip：已试过但没生效的按钮文本，跳过它们避免原地打转。
FIND_TEXT_JS = """(args) => {
  const pats = args[0] || [];
  const skip = args[1] || [];
  const nodes = Array.from(document.querySelectorAll(
    'button, [role=button], a, input[type=button], input[type=submit]'));
  const vh = window.innerHeight || 800;
  const inOverlay = (el) => {
    let p = el;
    for (let i = 0; i < 8 && p && p !== document.body; i++) {
      const st = window.getComputedStyle(p);
      if (st && (st.position === 'fixed' || st.position === 'sticky')) return true;
      p = p.parentElement;
    }
    return false;
  };
  let best = null;
  for (const n of nodes) {
    // input 类按钮的文字在 value 上（Amazon 的 #sp-cc-accept 就是这种）
    const raw = (n.innerText || n.textContent || n.value || '');
    const t = String(raw).replace(/\\s+/g, ' ').trim();
    if (!t || t.length > 60) continue;
    if (skip.indexOf(t) >= 0) continue;
    let pi = -1;
    for (let i = 0; i < pats.length; i++) {
      let re;
      try { re = new RegExp(pats[i], 'i'); } catch (e) { continue; }
      if (re.test(t)) { pi = i; break; }
    }
    if (pi < 0) continue;
    const r = n.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    const st = window.getComputedStyle(n);
    if (st && (st.display === 'none' || st.visibility === 'hidden')) continue;
    const vis = (r.top >= -40 && r.top <= vh && r.bottom > 0);
    const score = (inOverlay(n) ? 2 : 0) + (vis ? 1 : 0);
    // C237：三层分档 —— 「在弹窗浮层里」是硬事实，「语义强弱」是软信号。
    //   tier 2 = 在浮层内（CMP 弹窗几乎都是浮层）⇒ 值得点
    //   tier 1 = 在视口内 且 命中高置信规则（accept all / tout accepter ...）⇒ 可点
    //   tier 0 = 其余（弱规则如 "Ok"/"Got it" 且不在浮层）⇒ 一律不当成同意按钮
    // 20 Minutes 实测：页面没有 CMP，但顶部搜索框的「Ok」(18x20) 会被弱规则命中；
    // 只有 tier 0 被排除，才不会跑去点搜索按钮。
    const ov = inOverlay(n);
    const highConf = pi < 12;        // 规则表前 12 条＝明确的「全部同意」
    const tier = ov ? 2 : (vis && highConf ? 1 : 0);
    if (!best || tier > best.tier
        || (tier === best.tier && (pi < best.pi || (pi === best.pi && score > best.score)))) {
      best = { el: n, tier: tier, pi: pi, score: score, text: t };
    }
  }
  if (!best || best.tier === 0) return null;   // 弱信号且不在浮层 ⇒ 不是同意按钮
  document.querySelectorAll('[data-cw-consent]').forEach((e) => e.removeAttribute('data-cw-consent'));
  best.el.setAttribute('data-cw-consent', pats[best.pi]);
  return { pat: pats[best.pi], idx: best.pi, score: best.score, text: best.text };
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


def _probe_text(frame, skipped: set):
    """在单帧里嗅探「最佳文本候选」。返回 dict 或 None。失败不抛。"""
    try:
        return frame.evaluate(FIND_TEXT_JS, [TEXT_PATTERNS, sorted(skipped)])
    except Exception:
        return None


def _probe_and_click(page, note: list, skipped: Optional[set] = None) -> bool:
    """在全部 frame 里嗅探一次并尝试点击同意按钮。

    返回 True = 点击已发生**且复查确认候选消失**（弹窗真的被关掉）。
    C237：文本分支点击后必须复查 —— 旧实现只要点击动作没抛异常就当成功，
    于是「点了一个看不见的 OK」也会被记成「已点同意」（假成功）。
    """
    skipped = skipped if skipped is not None else set()

    for frame in _frames(page):
        # ---- A. 已知 CMP 选择器（一次往返嗅探）----
        try:
            sel = frame.evaluate(FIND_SELECTOR_JS, KNOWN_SELECTORS)
        except Exception:
            sel = None
        if sel and sel not in skipped:
            try:
                loc = frame.locator(sel).first
                if loc.count() > 0 and loc.is_visible(timeout=500):
                    if _click_in_frame(page, loc.element_handle()):
                        note.append(f"consent: 命中选择器 {sel}")
                        return True
            except Exception:
                pass

        # ---- B. 文本按钮（一次往返嗅探 + 标记 + 点击 + 复查）----
        info = _probe_text(frame, skipped)
        if not info:
            continue
        try:
            handle = frame.query_selector("[data-cw-consent]")
        except Exception:
            handle = None
        if handle is None:
            continue
        if not _click_in_frame(page, handle):
            skipped.add(info.get("text") or "")
            continue

        page.wait_for_timeout(900)
        # 复查：同一段文本仍是最佳候选 ⇒ 说明这个按钮不是关掉弹窗的那个。
        after = _probe_text(frame, skipped)
        if after and after.get("text") == info.get("text"):
            skipped.add(info.get("text") or "")
            note.append("consent: 点了「%s」但弹窗仍在，换下一个候选" % str(info.get("text"))[:24])
            continue
        note.append("consent: 点掉「%s」（/%s/，score=%s）"
                    % (str(info.get("text"))[:30], info.get("pat"), info.get("score")))
        return True

    # ---- C. shadow DOM 兜底（只在主文档，locator 会自动穿透 open shadow root）----
    for sel in SHADOW_SELECTORS:
        if sel in skipped:
            continue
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

    skipped: set = set()
    for attempt in range(max_attempts):
        if _probe_and_click(page, note, skipped):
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
    # C237：点过候选却没关掉弹窗时，绝不能写「未发现同意弹窗」—— 那是假信息。
    if skipped:
        note.append("consent: 试过 %d 个候选都没关掉弹窗（已试：%s），放弃"
                    % (len(skipped), "、".join(sorted(skipped))[:60]))
    elif body_text and MANAGE_HINTS.search(body_text):
        note.append("consent: 有弹窗但只有 Manage/Settings 类入口，未强行二级操作")
    else:
        note.append("consent: 未发现同意弹窗")
    return False
