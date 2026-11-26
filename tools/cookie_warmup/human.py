"""
cookie_warmup / human.py —— 拟人化动作原语。

为什么必须自己做这些原语：
    风控在行为层看的是「事件流的形状」，不是有没有点过某个元素。典型可判别特征：
      · 鼠标轨迹是直线 / 瞬移（Playwright 的 page.click() 直接跳到元素中心并点击）
      · 点击间隔完全一致（固定 sleep）
      · 页面滚动只有一次大跳（window.scrollTo）而不是连续的小滚轮事件
      · 页面停留时间恒定
    因此这里做三件事：
      ① 鼠标走二次贝塞尔曲线，逐点发 mousemove（带随机延时），点击用 mouse.down/up
         而不是 element.click()（后者在 CDP 层同样能点，但轨迹与按压时长不真实）；
      ② 滚动用 mouse.wheel 产生真实 wheel 事件，分多次、带停顿、偶尔回滚；
      ③ 「阅读停顿」期间插入手部微动，而不是静默等待。

注意：本模块不判断业务，只提供原语；失败一律返回 False / 静默跳过，绝不抛出让整轮中断。
"""

from __future__ import annotations

import math
import random

import config as cfg

# 光标的逻辑位置：Playwright 不暴露真实光标位置，自己维护（跨站点复用，
# 这样第二个站的第一次移动也不是从 (0,0) 瞬移过去）。
_cursor = {"x": 0.0, "y": 0.0, "ready": False}


def _viewport(page) -> dict:
    """取视口尺寸。

    有界面（headful，Playwright 只接管 CDP 时 viewport_size 常为 None）时，
    必须回落到 innerWidth/innerHeight —— 否则每次移动都会被错误地夹到默认值。
    """
    vp = None
    try:
        vp = page.viewport_size
    except Exception:
        vp = None
    if vp and vp.get("width") and vp.get("height"):
        return vp
    try:
        size = page.evaluate("() => ({width: window.innerWidth, height: window.innerHeight})")
        if size and size.get("width"):
            return size
    except Exception:
        pass
    return {"width": 1280, "height": 800}


def seed_cursor(page) -> None:
    """把光标初始化到视口中部的随机位置（模拟「手已经在鼠标上」）。"""
    vp = _viewport(page)
    _cursor.update(
        x=vp["width"] * random.uniform(0.35, 0.65),
        y=vp["height"] * random.uniform(0.30, 0.60),
        ready=True,
    )


def _clamp(x: float, y: float, vp: dict) -> tuple:
    return (
        min(max(x, 2.0), vp["width"] - 3.0),
        min(max(y, 2.0), vp["height"] - 3.0),
    )


def _bezier_points(p0: tuple, p3: tuple, steps: int) -> list:
    """二次贝塞尔（含缓入缓出）：返回从 p0 到 p3 的插值点。

    真实手部移动轨迹有两个特征：不是直线，且速度是「起步慢—中段快—收尾慢」。
    这里用一条带垂直偏移的三次贝塞尔 + smoothstep 时间重参数化来近似。
    """
    dx, dy = p3[0] - p0[0], p3[1] - p0[1]
    dist = math.hypot(dx, dy)
    if dist < 1.0:
        return [p3]
    # 与运动方向垂直的单位向量 → 控制点沿垂直方向随机偏移，形成弧线
    nx, ny = -dy / dist, dx / dist
    off = dist * random.uniform(0.10, 0.28)
    c1 = (
        p0[0] + dx * random.uniform(0.20, 0.40) + nx * off * random.uniform(-1, 1),
        p0[1] + dy * random.uniform(0.20, 0.40) + ny * off * random.uniform(-1, 1),
    )
    c2 = (
        p0[0] + dx * random.uniform(0.60, 0.80) + nx * off * random.uniform(-1, 1),
        p0[1] + dy * random.uniform(0.60, 0.80) + ny * off * random.uniform(-1, 1),
    )
    pts = []
    for i in range(1, steps + 1):
        t = i / steps
        tt = t * t * (3 - 2 * t)  # smoothstep：缓入缓出
        mt = 1 - tt
        x = mt ** 3 * p0[0] + 3 * mt ** 2 * tt * c1[0] + 3 * mt * tt ** 2 * c2[0] + tt ** 3 * p3[0]
        y = mt ** 3 * p0[1] + 3 * mt ** 2 * tt * c1[1] + 3 * mt * tt ** 2 * c2[1] + tt ** 3 * p3[1]
        pts.append((x, y))
    return pts


def human_move_to(page, x: float, y: float, steps: int | None = None) -> None:
    """沿贝塞尔曲线把鼠标移到 (x, y)。"""
    vp = _viewport(page)
    if not _cursor["ready"]:
        seed_cursor(page)
    tx, ty = _clamp(x, y, vp)
    pts = _bezier_points((_cursor["x"], _cursor["y"]), (tx, ty), steps or random.randint(*cfg.MOUSE_STEPS))
    for (px, py) in pts:
        try:
            page.mouse.move(px, py)
        except Exception:
            return
        page.wait_for_timeout(random.randint(*cfg.MOUSE_STEP_DELAY_MS))
    _cursor.update(x=tx, y=ty)


def micro_moves(page, times: int | None = None) -> None:
    """阅读期间的手部微动：短距离、快、无按压。"""
    vp = _viewport(page)
    for _ in range(times if times is not None else random.randint(*cfg.MICRO_MOVE_TIMES)):
        nx = _cursor["x"] + random.uniform(-45, 45)
        ny = _cursor["y"] + random.uniform(-30, 30)
        nx, ny = _clamp(nx, ny, vp)
        try:
            page.mouse.move(nx, ny, steps=random.randint(2, 5))
        except Exception:
            return
        _cursor.update(x=nx, y=ny)
        page.wait_for_timeout(random.randint(80, 420))


def human_pause(page, lo: float, hi: float) -> float:
    """随机停顿 lo~hi 秒；内部切片等待并在中途插入微动（避免「完全静止」）。"""
    total = random.uniform(lo, hi)
    remain = total
    while remain > 0:
        chunk = min(remain, random.uniform(0.6, 1.6))
        page.wait_for_timeout(int(chunk * 1000))
        remain -= chunk
        if remain > 0.8 and random.random() < 0.7:
            micro_moves(page, 1)
    return total


def human_scroll(page, rounds: int | None = None) -> int:
    """分多轮滚动页面，偶尔回滚。返回实际滚动轮数。"""
    rounds = rounds if rounds is not None else random.randint(*cfg.SCROLL_ROUNDS)
    vp = _viewport(page)
    # 先把鼠标放到内容区（滚轮事件在鼠标所在位置生效，真实用户也是这样）
    human_move_to(page, vp["width"] * random.uniform(0.30, 0.70),
                  vp["height"] * random.uniform(0.40, 0.75))
    done = 0
    for _ in range(rounds):
        try:
            page.mouse.wheel(0, random.randint(*cfg.SCROLL_STEP_PX))
        except Exception:
            break
        done += 1
        page.wait_for_timeout(random.randint(*cfg.SCROLL_GAP_MS))
        if random.random() < cfg.BACK_SCROLL_PROB:
            try:
                page.mouse.wheel(0, -random.randint(*cfg.BACK_SCROLL_PX))
            except Exception:
                pass
            page.wait_for_timeout(random.randint(200, 700))
        # 滚动之间偶尔微调鼠标位置（人不会一动不动地滚到底）
        if random.random() < 0.5:
            micro_moves(page, 1)
    return done


def human_click_handle(page, handle, timeout_ms: int = 3000) -> bool:
    """用真实的 移动→按下→抬起 点击一个 ElementHandle。

    故意不用 handle.click()：那个 API 会先瞬移（CDP Input.dispatchMouseEvent 一跳到中心）
    再点击，且按压时长固定，属于最容易被行为层识别的模式。
    """
    try:
        handle.scroll_into_view_if_needed(timeout=timeout_ms)
    except Exception:
        pass
    try:
        box = handle.bounding_box()
    except Exception:
        return False
    if not box or box["width"] < 4 or box["height"] < 4:
        return False
    # 点内部随机位置（避开边缘 30%），像人一样不会精确点正中心
    x = box["x"] + box["width"] * random.uniform(0.30, 0.70)
    y = box["y"] + box["height"] * random.uniform(0.35, 0.65)
    page.wait_for_timeout(random.randint(120, 480))
    human_move_to(page, x, y)
    page.wait_for_timeout(random.randint(60, 200))
    try:
        page.mouse.down()
        page.wait_for_timeout(random.randint(45, 130))  # 真实按压时长约 60-120ms
        page.mouse.up()
        return True
    except Exception:
        return False


def human_type(page, text: str, min_delay_ms: int = 60, max_delay_ms: int = 180) -> None:
    """逐字符输入（带随机延时与偶发停顿）。浏览流程默认不用，留给登录/搜索等扩展场景。"""
    for ch in text:
        page.keyboard.type(ch)
        page.wait_for_timeout(random.randint(min_delay_ms, max_delay_ms))
        if random.random() < 0.05:
            page.wait_for_timeout(random.randint(300, 900))
