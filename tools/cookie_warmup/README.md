# cookie_warmup —— 在现有指纹环境里沉淀真实 Cookie

在**已经配好指纹与 IP** 的环境里，通过本地 API 启动浏览器 → 拿到 CDP 调试地址 →
用 Playwright 接管这个**正在跑的实例** → 拟人化浏览高权重站点 → 让站点自己把
Cookie 写进 profile 目录。

## 为什么不自己 launch 一个浏览器

指纹（UA / 时区 / 语言 / WebGL / canvas noise）和代理都是**指纹浏览器启动时**注入的。
脚本自己 `playwright.launch()` 出来的是全新浏览器：没有注入、没有代理、cookie 写到
另一个目录 —— 等于在别的地方做了一遍无用功。

所以流程必须是：**产品启动环境 → 产品多开一个 CDP 端口 → 脚本通过 CDP 接管**。

## 目录结构

```
tools/cookie_warmup/
├── requirements.txt   依赖
├── config.py          ★ 运行参数（接入方式 / 端口 / 停留与滚动区间 / 成熟阈值）
├── sites_config.json  ★ 站点池（按国家分组，加国家只改这个文件，不碰代码）
├── adapters.py        指纹浏览器适配层（identra / adspower / bitbrowser / custom）
├── browser.py         CDP 接管（connect_over_cdp）+ 指纹自检
├── human.py           拟人化原语（贝塞尔轨迹 / 滚轮 / 按压 / 微动 / 停顿）
├── consent.py         Cookie 同意弹窗（CMP）处理（多语言按钮）
├── sites.py           站点池加载 / 国家识别 / 成熟判定 / 抽样
├── warmup.py          单站浏览编排（打开→同意→阅读→滚动→点站内链接→补足停留）
├── main.py            ★ 入口（启动→接管→判成熟→浏览→报告→清理）
└── logs/              运行报告（JSON）与可选截图
```

## 智能跳过：环境已成熟就不再折腾（C222）

接管浏览器后、访问**任何网站之前**，先数一遍当前 profile 的 Cookie 总数与覆盖域名数：

```
总数 >= 100  且  域名数 >= 30     ⇒ 判定为成熟活跃环境，直接结束
```

输出：

```
✅ 当前环境已有足够 Cookie（当前总数：218 个，域名：67 个），无需重复预热，已自动跳过
   如需强制预热（环境重置 / 长期闲置唤醒）：加 --force
```

为什么必须**两个条件同时满足**：只看 Cookie 数会被「单个站点写几百条 cookie」骗过 ——
那种环境走出这个站就是一张白纸。域名数才代表跨站广度。

阈值写在 `sites_config.json` 的 `matureCheck`，改阈值不用改代码：

```json
"matureCheck": { "cookies": 100, "domains": 30 }
```

跳过时：不打开任何站点、不写 Cookie、结果页显示「环境已成熟 · 无需重复预热」（不显示 0/0 站成功，
也不显示 Cookie 净增 —— 因为什么都没变），前端 Toast 是绿色的 ✅。

要强制跑一轮：命令行 `--force`，或接口 body 带 `{"force": true}`。

## 按出口 IP 自动匹配本土站点池（C222）

站点池在 `sites_config.json` 里按国家码分组，脚本读取当前环境的出口 `countryCode` 自动命中：

| 国家 | 站点数 | 分类 | 说明 |
|---|---|---|---|
| DE 德国 | 15 | news 7 / shop 5 / tool 3 | Spiegel、Zeit、FAZ、Heise、Amazon.de、Otto、Idealo… |
| FR 法国 | 15 | news 7 / shop 5 / tool 3 | Le Monde、Le Figaro、Frandroid、Amazon.fr、Cdiscount… |
| US 美国 | 17 | news 7 / shop 6 / tool 4 | NYT、CNN、Reuters、Amazon.com、Walmart、Reddit… |
| IT 意大利 | 14 | news 6 / shop 5 / tool 3 | Corriere、Repubblica、Amazon.it、Subito… |
| GLOBAL 兜底 | 8 | news 3 / shop 2 / tool 3 | 未配置的国家回退到这里（也用于 `--locale intl`）；补了 eBay / Booking.com 才能保证三类别齐全 |

加一个 GB / ES / JP 只需要在 `countries` 下加一个键：

```json
"GB": { "label": "英国", "language": "en", "sites": [
  { "name": "BBC", "url": "https://www.bbc.co.uk/", "category": "news", "weight": 1.3, "expect_consent": true }
] }
```

`category` 参与抽样（保证新闻 / 电商生活 / 知识工具各来一个），`weight` 是相对权重，
`expect_consent` 只影响「没点到同意」是否记为异常。

## 每轮都不重样：抽样与拟人化（C222）

- **每轮抽 3~4 站**：先把池按类别分组，按打乱后的类别顺序各取一个（加权随机），
  不足再全池加权补，最后整体打乱 ⇒ 三个类别都覆盖，且每个环境的访问序列不重合。
- **多语言 Cookie 同意**：`Accept all` / `Agree` / `Alle akzeptieren` / `Akzeptieren` /
  `Tout accepter` / `Accepter` / `Accetta tutto` / `Accetto`（`^agree$` 这类带锚点，
  避免误点「Agree to terms of service」）。
- **每站停留 30~60 秒**，且**不是开头一次性 sleep**：记目标时长，动作做完后用
  「分段停顿 + 50% 概率再滚一轮」补足 —— 「打开就不动」是最容易识别的机器人特征。
- **随机滚动 2~4 轮**（220~620px/轮，25% 概率回滚）、**随机点开 1~2 篇站内普通页**
  （排除登录 / 注册 / 下载 / 外部跳转 / 退出类链接）。

行为区间都在 `config.py`：`SITES_PER_RUN = (3, 4)`、`SITE_STAY_SECONDS = (30.0, 60.0)`、
`SCROLL_ROUNDS = (2, 4)`。

## 自动运行（C224 起**默认关闭**，需显式开启）

> ⚠️ **C224 变更：默认关。** 这个功能会主动替你开站点浏览，所以不因为你「没设置过」就默认执行。
> 要它自动跑，请到「系统设置 → Cookie 养成」把开关打开（或 `PUT /api/warmup/settings` body `{"auto":true}`）。
> 只想临时跑一轮？在该环境上手动点「养 Cookie」即可，不需要开任何开关。

打开开关后，在控制台点「启动」时，服务端会自动挑一个空闲 CDP 端口、启动环境、然后**在后台**跑这个脚本（默认 3~4 个站点），你不需要打开终端。

- **进行中**：浏览器里会多出一个正在浏览的标签；控制台提示「已在后台开始养 Cookie，完成后提示」。
- **完成**：浏览器自动前置一个结果页（站点明细 / Cookie 净增 / 新增域名 / 指纹自检），控制台右上角同时给绿色回执
  `✅ Cookie 预热完成 · 3/3 站` + `Cookie 188 → 201（+13）｜新增域名 3 个`，8 秒后自动消失，可手动关闭。
- **环境已成熟**（C222）：结果页显示「✅ 环境已成熟 · 无需重复预热」，Toast 绿色，绿色一行 6 秒消失。
- **失败 / 跳过**：同样有回执（红色 + 具体原因），浏览器里也会打开结果页说明哪一站为什么没成。
- **自动养 Cookie 未开启 / 已关闭**（C223/C224）：一个站都不访问、**也不发 Toast**（配置状态不是事件）；
  结果页会区分「未开启（默认关闭）」与「你关掉了」两种口径，前者引导你去系统设置打开。
  手动点「养 Cookie」时若总开关是关的，结果页会额外标一行「本次来源：手动触发（自动开关当前为关闭）」。

### 开关（C223）：三层，优先级从高到低

| 层级 | 位置 | 关掉后的效果 |
|---|---|---|
| ① 运维逃生阀 | 环境变量 `FPB_WARMUP_AUTO` | `0`/`false`/`off`/`no` ⇒ 全局强制不自动养；`1`/`true`/`on`/`yes` ⇒ 强制开（压过设置）。生效时**界面开关被禁用并说明来源**，UI 不可覆盖。 |
| ② 全局开关（落盘） | 控制台「系统设置 → Cookie 养成」／`PUT /api/warmup/settings` body `{"auto":true}` | **默认关**。打开后所有（未单独关闭的）环境启动都会自动养；关掉则都不养。状态存 `data/warmup_prefs.json`（`FPB_DATA_DIR`/`FPB_WARMUP_PREFS_FILE` 可重定向），`tmp+rename` 原子写，重启后仍生效。 |
| ③ 单环境开关 | 环境「编辑 → 启动时行为 → 启动后自动养 Cookie」／`PUT /api/profiles/:id` body `{"autoWarmup":false}` | 只有该环境不自动养。**缺省 = 开**，只有显式 `false` 才关（避免「没存过 = 关」的误判）。 |

②与③是**「与」关系**：全局关着时，单环境开着也不会跑（总开关是真正的主人）。
读当前值：`GET /api/warmup/settings` 返回 `{auto, source: 'env'|'settings'|'default', envOverride, saved, updatedAt}` ——
`source='default'` 表示从未设置过（此时 `auto=false`），UI 用它区分「默认未开启」和「你主动关掉了」。

关掉时**不只是跳过脚本**：`launch` 也不再为该环境挑 `--remote-debugging-port`
（端口只为「被外部脚本接管」服务，不接管就没必要在本地多监听一个调试端口）。
同时会把预热状态写成**可观察终态** `skipped / skipKind='auto_off'`（而不是沿用上一次的 `done`/`cancelled`），
否则关掉开关后仍会看到「Cookie 预热已完成」，会误判开关没生效。

手动触发是**显式意图**，不受开关拦截（开关关着点「养 Cookie」照跑）。

调用与查询：

| 目的 | 做法 |
|---|---|
| 单个环境默认不预热 | `PUT /api/profiles/:id` body `{"autoWarmup":false}` |
| 全局停用（持久） | 系统设置面板的开关，或 `PUT /api/warmup/settings` `{"auto":false}` |
| 全局停用（临时/运维） | 环境变量 `FPB_WARMUP_AUTO=0`（重启服务即恢复） |
| 查开关当前值 | `GET /api/warmup/settings` |
| 查进度 | `GET /api/browser/:id/warmup` |
| 手动再跑一轮（开关关着也可用） | `POST /api/browser/:id/warmup`（body 可带 `{"sites":5}`） |
| 忽略成熟判定强制跑 | `POST /api/browser/:id/warmup`，body 带 `{"force":true}` |
| 取消 | `POST /api/browser/:id/warmup/cancel`（已审计 `warmup.cancel`） |

边界（都实测过，别猜）：

- 服务端用的是**系统 Python**（PATH 上的 `python`/`py`，找不到时回落 `~/.workbuddy/binaries/python/versions/*/python.exe` 与 `C:/Python3xx`）。可用 `FPB_PYTHON` 显式指定。
  依赖缺失时预热状态是 `skipped` 并给出原因，**不影响环境启动**。
- 「自动预热」只挂在 HTTP 的 `POST /browser/:id/launch` 上。**AI 任务（runtime/engine）直接调 `browserManager.launch`，不会触发它** —— 任务要的是精确操作，不该被后台浏览抢带宽。
- **全局并发 = 1**：同时预热多个环境会互相抢代理带宽、反而每站都更容易超时，所以后启动的会排队（状态 `queued`），前一个结束自动接上。实测两个环境各 1 站：先到 76s 完成，后到排队 70s 后接上、66s 完成，均 1/1 成功。
  排队中的环境若在开跑前开关被关掉，会按新开关丢弃（`skipped` / `skipKind='auto_off'`），**不会永远卡在 `queued`**。
- 预热必须接管产品启动的那个实例，而 CDP 端口是启动参数、无法热加 ⇒ **开着自动预热**的环境一定带调试端口（只绑 127.0.0.1）；关掉后不再开。
  关掉后手动点「养 Cookie」时若当前会话没有端口，接口会**自动带端口重启该环境**再接管
  （响应回传 `relaunchedForCdp: true`，浏览器窗口会重开一次）—— 这样「手动不受开关影响」才是真的，
  而不是把用户顶在「要端口 → 得去打开开关 → 打开后还得手动重启」的死循环里。
- 结果页是**快照**，Cookie 本体由 Chromium 异步 flush 到 profile 目录，关窗口不会丢。

## 安装

```bash
cd tools/cookie_warmup
pip install -r requirements.txt
# 注意：不需要 `playwright install`。我们接管的是产品启动的浏览器，不是 Playwright 自己的。
```

## 运行

```bash
# 默认：读 config.py（Identra / 127.0.0.1:8787 / PROFILE_ID / CDP 9333）
# 环境已成熟（Cookie>=100 且域名>=30）会自动跳过，不访问任何网站
python main.py

# 强制跑一轮（环境重置后 / 长期闲置唤醒 / 想再补点跨站 Cookie）
python main.py --force

# 指定环境与站数
python main.py --profile p_mwxfm18pvqub --sites 4

# 结束后关闭浏览器（默认保持打开）
python main.py --close-after

# 指定国家池（默认按出口 IP 的 countryCode 自动选；intl = GLOBAL 兜底池）
python main.py --locale DE
python main.py --locale intl --seed 42

# 用自带的站点清单覆盖（一行一个 URL，# 开头为注释）
python main.py --force --custom-sites my_sites.txt
```

常用参数：`--adapter` `--api-url` `--profile` `--cdp-port` `--sites` `--locale`
`--force` `--keep-open/--close-after` `--shot` `--seed` `--custom-sites`。

`--locale` 接受 `auto`（默认，按出口 IP）/ 国家码（`DE` `FR` `US` `IT` `GLOBAL`）/
`de`（德语区，同 DE）/ `intl`（同 GLOBAL）/ `all`（全池随机）。

## 适配不同的指纹浏览器

差异只有两件事：**启动接口**和**响应里 ws 的位置**。`adapters.py` 已内置三种，其它产品用 `custom`。

| 产品 | ADAPTER | 启动接口 | ws 在响应里的位置 |
|---|---|---|---|
| Identra（本仓库） | `identra` | `POST /api/browser/{id}/launch`，body 传 `{"cdpPort": 9333}` | `cdp.wsUrl`（服务端代查 `/json/version`） |
| AdsPower | `adspower` | `GET /api/v1/browser/start?user_id=<id>&headless=0` | `data.ws.puppeteer` |
| 比特浏览器 | `bitbrowser` | `POST /browser/open`，body `{"id":"<id>"}` | `data.ws` |
| 其它产品 | `custom` | 由 `config.py` 的 `CUSTOM_*` 模板描述 | `CUSTOM_WS_JSON_PATH`（点路径，如 `data.ws.puppeteer`） |

`custom` 的等价配置示例：

```python
# 类比 AdsPower
CUSTOM_START_METHOD = "GET"
CUSTOM_START_PATH = "/api/v1/browser/start"
CUSTOM_START_QUERY = {"user_id": "{profile_id}", "headless": "0"}
CUSTOM_WS_JSON_PATH = "data.ws.puppeteer"
```

新增一个产品只需在 `adapters.py` 里加一个 `BaseAdapter` 子类 + 在 `build_adapter()` 里加一条分支。

**Identra 特有说明**：CDP 端口是**启动参数**。如果环境已经在跑且启动时没开端口，本脚本
带 `--cdp-port` 请求时会触发服务端重建会话（窗口会关掉再打开一次，约 3~10s）。
这是必要的：端口无法热加。

## 它到底做了什么「拟人化」

| 层 | 真实浏览器 | 拙劣脚本（易识别） | 本脚本 |
|---|---|---|---|
| 鼠标 | 曲线、加减速、落点有偏移 | 瞬移到元素中心 | 二次贝塞尔 + smoothstep 缓动，20~46 个插值点，每点 4~22ms |
| 点击 | 按压 60~120ms | `element.click()` 瞬时 | `mouse.down` → 45~130ms → `mouse.up` |
| 滚动 | 连续小滚轮，偶尔回滚 | 一次 `scrollTo(bottom)` | `mouse.wheel` 3~6 轮，220~620px/轮，25% 概率回滚 |
| 停留 | 30~60s，且手会微动 | `sleep(5)` 固定 | 目标时长 30~60s 随机；动作做完后「分段停顿 + 偶尔再滚一轮」补足 |
| 路径 | 首页→点进二级页→返回 | 只停在首页 | 随机点 1~2 个**同站**普通链接，读完返回 |

站点侧还会做两件必要的「业务」动作：
- **点掉 Cookie 同意**（OneTrust / Didomi / Sourcepoint / Cookiebot / Usercentrics 等，
  含德/法/意/西/荷多语言文本，见 `consent.py`）。欧盟站不点同意，非必要 cookie
  **一个都不会写** —— 这是欧洲出口环境最容易踩空的一步。
- **站点按出口 IP 的国家自动切池**（德国出口走 DE 15 站、法国走 FR…），
  未配置的国家回退 GLOBAL 池，让轨迹与环境自洽。

## 输出

- 控制台：每站的用时 / 滚动 / 点击 / 是否点到同意 / cookie 与域名增量，以及
  「指纹自检：接管前后是否漂移」（应始终一致）。
- `logs/warmup_<时间戳>.json`：完整报告（环境状态、逐站明细、新增域名列表）。
  关键字段：`country`（实际使用的池）/ `countryRequested`（请求的）/ `matureCheck`
  （当时 Cookie 数、域名数、阈值、是否成熟）/ `skippedMature`（是否因成熟跳过）/ `force`。
- `--shot` 时 `logs/shot_*.png`。

## 常见问题

- **我不想让它自动养，怎么彻底关掉**（C223）：控制台「系统设置 → Cookie 养成」关掉总开关，
  或只关某个环境（编辑环境 → 启动时行为）。关掉后启动环境既不预热、也不再开 CDP 调试端口；
  手动点「养 Cookie」仍可临时跑一轮。运维侧想一刀切用 `FPB_WARMUP_AUTO=0`（界面会显示为「被环境变量强制关闭」）。
- **开关明明是开的，为什么这次没养**：`GET /api/warmup/settings` 看 `source`/`envOverride`，
  再看该环境的 `autoWarmup` 是否为 `false`（两者是「与」关系），以及 `GET /api/browser/:id/warmup`
  的 `skipKind` —— `mature` 是「环境已成熟跳过」（正常），`auto_off` 是「开关关着没执行」。
- **明明点的是「预热」，结果说「环境已成熟，已自动跳过」**：这是 C222 的防重复逻辑，
  当前环境 Cookie ≥ 100 且域名 ≥ 30。要真的跑一轮就加 `--force`（或接口 body `{"force":true}`）。
- **想让它每次都跑，不看阈值**：把 `sites_config.json` 的 `matureCheck` 调高，或调用时恒带 `force`。
- **连接被拒 / ECONNREFUSED**：CDP 端口没开或已被占用。Identra 用 `--cdp-port` 触发重建；
  AdsPower / 比特无需端口，检查返回的 ws 是否为空。
- **Cookie 没增加**：先看报告里 `consent` 是否为 true。欧盟站未同意时几乎不写 cookie。
  其次确认访问的是 `https://` 而非跳转到了同意页。
- **任务结束浏览器被关掉了**：本脚本默认 `--keep-open`，不会关。除非显式 `--close-after`。
- **不要调 `browser.close()`**：在 `connect_over_cdp` 场景下它会**真正关闭浏览器**。
  断开观察只需让脚本结束（代码里没有任何 `br.close()`）。
- **第一次运行较慢**：产品启动含代理预热 + 出口 IP 体检（通常 5~20s），属正常。
