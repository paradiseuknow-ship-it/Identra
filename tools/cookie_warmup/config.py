"""
cookie_warmup / config.py —— 全部可调项集中于此，改这里，不改逻辑。

设计原则：
1) 任何「环境相关」的东西（API 地址、profile id、端口）都可被环境变量覆盖，
   方便 CI / 批量脚本注入，不用改文件；
2) 任何「行为相关」的东西（停顿秒数、滚动次数、点击数）都用区间而不是定值，
   定值行为会形成可被统计识别的固定节律；
3) 指纹浏览器差异只体现在 adapters.py 的 ADAPTER 选择上，浏览逻辑与产品无关。
"""

from __future__ import annotations

import os

# --------------------------------------------------------------------------
# 一、指纹浏览器接入
# --------------------------------------------------------------------------
# ADAPTER 取值：
#   "identra"    —— 本仓库自建指纹浏览器（指纹注入 / 代理 / 时区语言对齐都在服务端完成，
#                   脚本只负责「启动 + 接管 + 浏览」，是三者中指纹质量最高的路径）
#   "adspower"   —— AdsPower 本地 API（默认 http://127.0.0.1:50325）
#   "bitbrowser" —— 比特浏览器本地 API（默认 http://127.0.0.1:54345）
#   "custom"     —— 其它同类产品，用下方 CUSTOM_* 模板描述其接口形状
ADAPTER = os.getenv("CW_ADAPTER", "identra")

# 本地 API 根地址。Identra 默认 8787；AdsPower 50325；比特 54345。
API_URL = os.getenv("CW_API_URL", "http://127.0.0.1:8787")

# 要预热的环境 ID（Identra 的 profile id / AdsPower 的 user_id / 比特的 id）
PROFILE_ID = os.getenv("CW_PROFILE_ID", "p_mwxfm18pvqub")

# 仅 Identra 用：部署为「token 模式」时必填（本地 local 模式留空即可）。
# 对应请求头 x-fpb-token；也支持 Authorization: Bearer。
API_KEY = os.getenv("CW_API_KEY", "")

# --------------------------------------------------------------------------
# 二、CDP 接管端口
# --------------------------------------------------------------------------
# 关键：接管的前提是浏览器启动时带 --remote-debugging-port。
#   Identra：把 CDP_PORT 传给 launch 接口即可（服务端会自动加参数；不传则不开端口）。
#   AdsPower / 比特：产品自身会开调试端口并在 start 响应里回 ws，无需本项。
CDP_PORT = int(os.getenv("CW_CDP_PORT", "9333"))

# 接管失败时的重试：Chromium 端口监听通常比 API 返回晚 0.2~2s。
CDP_CONNECT_RETRIES = 8
CDP_CONNECT_INTERVAL_S = 1.0

# --------------------------------------------------------------------------
# 三、custom 适配器接口模板（只有 ADAPTER=="custom" 时生效）
# --------------------------------------------------------------------------
# 以比特浏览器为例的等价描述：
#   CUSTOM_START_METHOD = "POST"
#   CUSTOM_START_PATH   = "/browser/open"
#   CUSTOM_START_BODY   = {"id": "{profile_id}"}
#   CUSTOM_WS_JSON_PATH = "data.ws"
#   CUSTOM_STOP_PATH    = "/browser/close"
#   CUSTOM_STOP_BODY    = {"id": "{profile_id}"}
# 以 AdsPower 为例（GET）：
#   CUSTOM_START_METHOD = "GET"
#   CUSTOM_START_PATH   = "/api/v1/browser/start"
#   CUSTOM_START_QUERY  = {"user_id": "{profile_id}", "headless": "0"}
#   CUSTOM_WS_JSON_PATH = "data.ws.puppeteer"
CUSTOM_START_METHOD = os.getenv("CW_CUSTOM_START_METHOD", "POST")
CUSTOM_START_PATH = os.getenv("CW_CUSTOM_START_PATH", "/browser/open")
CUSTOM_START_BODY = {"id": "{profile_id}"}
CUSTOM_START_QUERY: dict = {}
CUSTOM_WS_JSON_PATH = os.getenv("CW_CUSTOM_WS_PATH", "data.ws")
CUSTOM_STOP_METHOD = os.getenv("CW_CUSTOM_STOP_METHOD", "POST")
CUSTOM_STOP_PATH = os.getenv("CW_CUSTOM_STOP_PATH", "/browser/close")
CUSTOM_STOP_BODY = {"id": "{profile_id}"}

# --------------------------------------------------------------------------
# 四、浏览行为参数（全部是区间 → 每次运行节律不同）
# --------------------------------------------------------------------------
SITES_PER_RUN = (3, 4)          # 每轮随机访问几个站（C222：3~4，覆盖三类别后不乱加）
# C240：达标续跑的批数上限。1 = 只跑一批（默认，保持既有语义不变）；
# 产品内自动预热传 3 —— 一批没达标就再补一批，最多 3 批（9 站）。
MAX_WARMUP_BATCHES = 1
PAGE_TIMEOUT_MS = 30_000        # 页面加载超时（单站失败只跳过，不中断整体）
PAGE_GOTO_WAIT_UNTIL = "domcontentloaded"   # SPA 用 load 会长时间空等

# --------------------------------------------------------------------------
# C256 就绪门：**全新环境首启**时 Chrome 有一段不可用窗口 —— 实测（同一出口 IP）
#   已有 profile 再启动：3/3 站 200（首站 83s）
#   全新 profile 首启  ：3/3 站各 30.0s TimeoutError，cookie 0→0，域名 0→0
#   同一环境 3 分钟后  ：3/3 站可达（10.3s / 5.0s / 4.5s）
# 也就是「IP 没问题、预热逻辑没问题，是首启那一刻浏览器还拿不到任何响应」。
# 旧实现直接开跑并把结果写成「代理不可达」，把用户引向换 IP 的错误方向。
# 现在：正式计时前先做一次「真实目标站的 commit 级探测」，能拿到响应才开始，
# 拿不到就等（有上限、有进度、不静默）。对任何成因（首启初始化 / 上游拥塞 /
# 代理抖动）都有效，且不依赖具体机制成立。
# --------------------------------------------------------------------------
READY_BUDGET_S = float(os.getenv("CW_READY_BUDGET_S", "150"))   # 就绪门总等待上限（秒）
READY_PROBE_TIMEOUT_MS = int(os.getenv("CW_READY_PROBE_TIMEOUT_MS", "8000"))  # 单次探测超时
READY_RETRY_GAP_S = float(os.getenv("CW_READY_RETRY_GAP_S", "3"))  # 两次探测间隔
# 就绪门通过后，单站首次导航仍超时的话再补一次（站点级抖动，与首启窗口无关）
SITE_NAV_RETRIES = int(os.getenv("CW_SITE_NAV_RETRIES", "1"))

READ_PAUSE = (3.0, 8.0)         # 每站「阅读」主停顿（秒）
PAUSE_AFTER_CONSENT = (1.0, 2.5)
PAUSE_AFTER_CLICK = (2.0, 5.0)
PAUSE_BEFORE_LEAVE = (1.0, 3.0)

# C222：单站目标停留时长（秒）。用户要求「每站随机浏览 30~60 秒」——
# 实现方式不是开头 sleep 一大段（那是「打开就不动」，最像机器人），
# 而是记下目标时长，动作做完后用「继续滚动 + 分段微动停顿」把时间填满。
SITE_STAY_SECONDS = (30.0, 60.0)

SCROLL_ROUNDS = (2, 4)          # 每站滚动轮数（C222：2~4 次）
SCROLL_STEP_PX = (220, 620)     # 单次滚动距离
SCROLL_GAP_MS = (300, 1300)     # 两次滚动之间的停顿
BACK_SCROLL_PROB = 0.25         # 回滚概率（真实用户会往回看）
BACK_SCROLL_PX = (80, 260)

CLICKS_PER_SITE = (1, 2)        # 每站点击几个站内链接
MAX_STAY_PER_SITE_S = 180       # 单站最长停留（防跑飞；正常 30~60s 到不了这里）
MAX_PAGES_OPEN = 6              # 自检：任务自建的标签页总数上限（超过即视为泄漏）

# C222：成熟环境自动跳过（防重复预热）。阈值可在 sites_config.json 的
# matureCheck 段覆盖；这里是「配置缺失时的默认值」。
MATURE_COOKIES = 100            # Cookie 总数 >= 该值
MATURE_DOMAINS = 30             # 且覆盖域名数 >= 该值 ⇒ 判定已成熟，跳过预热

MOUSE_STEPS = (18, 46)          # 鼠标轨迹插值点数
MOUSE_STEP_DELAY_MS = (4, 22)   # 每个插值点之间的延时
MICRO_MOVE_TIMES = (1, 4)       # 「阅读」期间的微小手部抖动次数

# 任务结束后是否保持浏览器打开
#   True  —— 只断开 CDP 连接，窗口与 profile 留在运行态（推荐：cookie 落盘后用户可继续用）
#   False —— 调对应产品的 stop 接口关闭浏览器（cookie 已写入 user-data-dir，关掉不会丢）
KEEP_BROWSER_OPEN = os.getenv("CW_KEEP_OPEN", "1") not in ("0", "false", "False")

# --------------------------------------------------------------------------
# 五、站点选择策略
# --------------------------------------------------------------------------
# "auto" —— 按环境的出口国家自动选语区（德国环境优先德语站，更符合真实用户轨迹）
# "de" / "intl" —— 强制指定
LOCALE_GROUP = os.getenv("CW_LOCALE", "auto")

# 新增标签页是否复用「启动落地页」那个 tab（True 会改变用户当前页）
# 默认 False：另开一个任务专用标签页，结束时关掉，不污染用户窗口。
REUSE_FIRST_TAB = False

# --------------------------------------------------------------------------
# 六、输出
# --------------------------------------------------------------------------
LOG_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "logs")
SCREENSHOT_EACH_SITE = os.getenv("CW_SHOT", "0") in ("1", "true", "True")

# 随机种子：留空=每次不同（推荐）；填整数=可复现（调试用）
RANDOM_SEED = os.getenv("CW_SEED", "").strip() or None
