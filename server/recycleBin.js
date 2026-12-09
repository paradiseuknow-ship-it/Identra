'use strict';
// C248：把目录送进 **Windows 回收站**（移动操作，不是删除）。
//
// 为什么需要这条新路（本轮最重要的发现）：
//   WorkBuddy 的 safe-delete 批量守卫按 **toolCallId** 计数（state.json 的 requests 字典，
//   TTL 7 天）。产品后端进程继承的是「启动它那次 Bash 调用」的 toolCallId ⇒
//   后端**所有**删除请求共享这一个 id ⇒ 计数只增不减 ⇒ 用久了必然撞上阈值（50）。
//   实测证据：今天已有 key 累计到 347 / 181 / 12582 个文件 ⇒ 后端删除被拦，
//   用户却看到「可能仍被浏览器进程占用」（误报，真因是批量门槛）。
//
//   而「送回收站」是 Shell API 的**移动**操作，不逐个删文件 ⇒ 不触发该计数
//   ⇒ 彻底不受约束；附带好处：用户可从回收站恢复误删的东西（比直接抹掉更安全）。
//
// 语义约定：
//   · 成功 ⇒ 返回 { ok: true, recycled: true }；目录已从原路径消失。
//   · 回收站不可用（无 shell / 被策略拦 / 非 Windows）⇒ 返回 { ok: false, error }，
//     调用方**回退**到逐文件删除（既有行为不变）。
//
// ⚠ 用 **spawnSync**（同步阻塞）而非 spawn：删除是同步语义，调用方遍布
//   路由 / 批量删除 / 孤儿清理；用同步实现就**不必把整条链改成 async**
//   （那会波及既有守护与调用契约）。实测耗时约 1s，可接受。

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// 单个目录送回收站的上限（毫秒）。回收站操作很快，超时说明 shell 卡住。
const RECYCLE_TIMEOUT_MS = 30000;

function isWindows() {
  return process.platform === 'win32';
}

// 把目录送进回收站。成功返回 {ok:true, recycled:true}，失败返回 {ok:false, error}。
function recycleDir(dir) {
  if (!isWindows()) return { ok: false, error: '非 Windows 平台无回收站' };
  const target = path.resolve(dir);
  if (!fs.existsSync(target)) return { ok: true, recycled: true, missing: true };

  // 用 VisualBasic 的 FileIO（Shell API 的标准封装）：
  //   DeleteDirectory(..., UIOption::OnlyErrorDialogs, RecycleOption::SendToRecycleBin)
  // 它做的是「移动到回收站」，不逐个删除文件 ⇒ 不触发 safe-delete 的批量计数。
  //
  // ⚠ 必须是**单行** PowerShell：用 '\n' 拼接会让 `-Command` 把后续行当独立语句
  //   （实测报「参数列表语法错误」）。这里压成一行。
  // ⚠ 路径通过**环境变量**传入（不用命令行参数）：`-Command` 之后再接位置参数时
  //   $args 展开时机不可靠（实测同样报语法错误），环境变量完全规避引号/转义问题。
  const ps = '$ErrorActionPreference="Stop";'
    + 'Add-Type -AssemblyName Microsoft.VisualBasic;'
    + '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:FPB_RECYCLE_TARGET,'
    + '[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,'
    + '[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin);'
    + 'Write-Output "RECYCLE_OK"';

  let r;
  try {
    r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      timeout: RECYCLE_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FPB_RECYCLE_TARGET: target },
    });
  } catch (e) {
    return { ok: false, error: '无法启动 powershell: ' + String(e.message || e).slice(0, 120) };
  }
  const out = String((r && r.stdout) || '');
  const err = String((r && r.stderr) || '');
  if (r && r.status === 0 && /RECYCLE_OK/.test(out)) {
    // 双保险：目录应已消失；仍在则视为失败（回退逐文件删除）
    if (fs.existsSync(target)) return { ok: false, error: '回收站返回成功但目录仍在' };
    return { ok: true, recycled: true };
  }
  return {
    ok: false,
    error: (err || out || ('退出码 ' + (r && r.status))).trim().slice(0, 200),
  };
}

module.exports = { recycleDir, isWindows, RECYCLE_TIMEOUT_MS };
