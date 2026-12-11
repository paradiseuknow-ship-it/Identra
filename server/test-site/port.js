'use strict';

// test-site 端口的单一事实源（C258）。
//
// 为什么不再写死：Windows 上 Hyper-V/WinNAT 会**动态**预留一段 TCP 端口，
// `netsh int ipv4 show excludedportrange protocol=tcp` 可以查到；该保留段会随系统重启
// 与网络配置变更而漂移（2026-09 实测是 8446~9061，2026-12-11 实测是 9079~9278 +
// 9333~9432 + 9453~9552 + 9553~9652 + 9653~9752 …）。历史上端口写死 9555，宿主漂移后
// 该端口落进保留段，绑定直接 `listen EACCES: permission denied`（绑 127.0.0.1 同样
// EACCES，与 0.0.0.0 无关），夹具站起不来 ⇒ 依赖它的套件整批假红。
//
// 因此：默认值 + 环境变量覆盖。宿主再漂移时用 `TEST_SITE_PORT=xxxxx` 换端口即可，
// 不需要改代码；所有消费方（夹具站、启动助手、mock planner、测试套件）都必须从这里取，
// 任何地方再出现 `localhost:<写死端口>` 都视为回归（test_c258 静态守护）。
//
// 默认值为什么是 18555 而不是 18080：18080 在本机被 Docker Desktop 后端常驻占用
// （实测 127.0.0.1:18080 LISTENING，com.docker.backend），沿用会让夹具站恒 EADDRINUSE。
// 选 18555 是因为它承接旧值 9555 便于辨认，且实测本机可绑（2026-12-11）。
const PORT = Number(process.env.TEST_SITE_PORT || 18555);

module.exports = { PORT, BASE: 'http://localhost:' + PORT };
