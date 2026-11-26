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
├── config.py          ★ 全部配置（接入方式 / 端口 / 行为参数 / 站点语区）
├── adapters.py        指纹浏览器适配层（identra / adspower / bitbrowser / custom）
├── browser.py         CDP 接管（connect_over_cdp）+ 指纹自检
├── human.py           拟人化原语（贝塞尔轨迹 / 滚轮 / 按压 / 微动 / 停顿）
├── consent.py         Cookie 同意弹窗（CMP）处理
├── sites.py           高权重站点池（可按语区分组，支持外部 sites.json 覆盖）
├── warmup.py          单站浏览编排（打开→同意→阅读→滚动→点站内链接）
├── main.py            ★ 入口（启动→接管→浏览→报告→清理）
└── logs/              运行报告（JSON）与可选截图
```

## 安装

```bash
cd tools/cookie_warmup
pip install -r requirements.txt
# 注意：不需要 `playwright install`。我们接管的是产品启动的浏览器，不是 Playwright 自己的。
```

## 运行

```bash
# 默认：读 config.py（Identra / 127.0.0.1:8787 / PROFILE_ID / CDP 9333）
python main.py

# 指定环境与站数
python main.py --profile p_mwxfm18pvqub --sites 4

# 结束后关闭浏览器（默认保持打开）
python main.py --close-after

# 只跑国际站 / 可复现调试
python main.py --locale intl --seed 42
```

常用参数：`--adapter` `--api-url` `--profile` `--cdp-port` `--sites` `--locale`
`--keep-open/--close-after` `--shot` `--seed` `--custom-sites`。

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
| 停留 | 3~8s，且手会微动 | `sleep(5)` 固定 | 区间随机停顿，期间插入 1~4 次手部微动 |
| 路径 | 首页→点进二级页→返回 | 只停在首页 | 随机点 1~2 个**同站**普通链接，读完返回 |

站点侧还会做两件必要的「业务」动作：
- **点掉 Cookie 同意**（OneTrust / Didomi / Sourcepoint / Cookiebot / Usercentrics 等，
  含德法西意荷多语言文本）。欧盟站不点同意，非必要 cookie **一个都不会写** —— 这是
  欧洲出口环境最容易踩空的一步。
- 站点选择按出口国家自动切语区（德国环境优先德系站），让轨迹与环境自洽。

## 输出

- 控制台：每站的用时 / 滚动 / 点击 / 是否点到同意 / cookie 与域名增量，以及
  「指纹自检：接管前后是否漂移」（应始终一致）。
- `logs/warmup_<时间戳>.json`：完整报告（环境状态、逐站明细、新增域名列表）。
- `--shot` 时 `logs/shot_*.png`。

## 常见问题

- **连接被拒 / ECONNREFUSED**：CDP 端口没开或已被占用。Identra 用 `--cdp-port` 触发重建；
  AdsPower / 比特无需端口，检查返回的 ws 是否为空。
- **Cookie 没增加**：先看报告里 `consent` 是否为 true。欧盟站未同意时几乎不写 cookie。
  其次确认访问的是 `https://` 而非跳转到了同意页。
- **任务结束浏览器被关掉了**：本脚本默认 `--keep-open`，不会关。除非显式 `--close-after`。
- **不要调 `browser.close()`**：在 `connect_over_cdp` 场景下它会**真正关闭浏览器**。
  断开观察只需让脚本结束（代码里没有任何 `br.close()`）。
- **第一次运行较慢**：产品启动含代理预热 + 出口 IP 体检（通常 5~20s），属正常。
