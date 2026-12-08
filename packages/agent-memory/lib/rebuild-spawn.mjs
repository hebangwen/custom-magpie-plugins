// 把重建交给一个脱离宿主的进程：magpie 重启插件宿主时，重建还在跑。
// 宿主只负责在启动时看到页面发来的请求，写一个「正在准备」状态并把活派出去。

import { spawn } from "node:child_process"
import { openSync, closeSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ensureStore, storeRoot } from "./manifest.mjs"
import { publishStore, setLiveJob } from "./status.mjs"
import { rebuildRunning } from "./rebuild.mjs"
import { isoOf } from "./util.mjs"

const workerPath = fileURLToPath(new URL("../bin/rebuild.mjs", import.meta.url))

export function spawnRebuild() {
  if (rebuildRunning()) return { started: false, running: true }

  const mf = ensureStore()
  const model = mf.active.model || null
  const now = isoOf(Date.now())
  setLiveJob({
    kind: "rebuild",
    model,
    state: "running",
    phase: "enumerating",
    done: 0,
    total: 0,
    chunks: 0,
    failed: 0,
    startedAt: now,
    updatedAt: now,
    error: "",
  })
  publishStore(mf)

  // 后台进程的 stderr 落到 rebuild.log：起不来/崩了有据可查。
  let logFd = null
  try {
    logFd = openSync(join(storeRoot(), "rebuild.log"), "a")
    const child = spawn(process.execPath, [workerPath], {
      detached: true,
      stdio: ["ignore", "ignore", logFd],
      env: process.env,
    })
    child.unref()
    return { started: true, pid: child.pid }
  } catch (e) {
    const msg = String(e?.message || e)
    setLiveJob({
      kind: "rebuild",
      model,
      state: "failed",
      phase: "done",
      done: 0,
      total: 0,
      chunks: 0,
      failed: 0,
      startedAt: now,
      updatedAt: isoOf(Date.now()),
      error: `没能启动重建进程：${msg}`,
    })
    publishStore(ensureStore())
    return { started: false, error: msg }
  } finally {
    if (logFd !== null) {
      try {
        closeSync(logFd)
      } catch {}
    }
  }
}
