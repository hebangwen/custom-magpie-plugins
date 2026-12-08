#!/usr/bin/env node
// 重建索引的后台进程：由插件宿主在收到页面的「重建索引」后以 detached 方式
// 启动，magpie/宿主重启都不会打断它。进度写 page/status.js，页面轮询。
//
// 手动跑也可以（和页面上的按钮等价）：
//   ~/.cache/magpie/bun/*/magpie-bun bin/rebuild.mjs

try {
  const { applyOptions, loadOptionsFromDisk } = await import("../lib/config.mjs")
  const { runRebuildWorker } = await import("../lib/rebuild.mjs")
  applyOptions(loadOptionsFromDisk())
  const out = await runRebuildWorker()
  if (!out.ok && !out.busy) {
    console.error(`[${new Date().toISOString()}] 重建失败：${out.error}`)
    process.exitCode = 1
  }
} catch (e) {
  console.error(`[${new Date().toISOString()}] 重建进程异常：${e?.stack || e}`)
  process.exitCode = 1
}
