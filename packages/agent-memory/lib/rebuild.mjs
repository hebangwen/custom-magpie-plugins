// 设置页上的「重建索引」：重新读取勾选的来源、按当前分块设置重切、用当前
// 索引的模型重新嵌入，写回同一代边车。
//
// 它跑在一个**脱离插件宿主**的进程里（bin/rebuild.mjs）：magpie 重启宿主
// 不会打断它，宿主启动时只负责把请求交出去。进度写进 page/status.js，页面
// 轮询显示；进程死掉锁会过期，页面可以再点一次重试。
//
// 和换模型不同，重建不换 embedding 空间（模型没变），所以逐个会话原子替换就
// 够了：任何时刻检索都能用，不会出现半条记录。

import { readFileSync, writeFileSync, unlinkSync, openSync, closeSync, writeSync } from "node:fs"
import { join } from "node:path"
import { ensureStore, storeRoot, updateManifest } from "./manifest.mjs"
import { runIndex } from "./indexer.mjs"
import { publishStore, setLiveJob } from "./status.mjs"
import { isoOf } from "./util.mjs"

const LOCK_MS = 6 * 3600_000

function lockPath() {
  return join(storeRoot(), "rebuild.lock")
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === "EPERM"
  }
}

// 有个重建进程在跑吗？宿主启动、页面重试都看这个。
export function rebuildRunning() {
  try {
    const l = JSON.parse(readFileSync(lockPath(), "utf8"))
    if (!l || !l.pid) return false
    if (Date.now() - Number(l.at || 0) > LOCK_MS) return false
    return alive(l.pid)
  } catch {
    return false
  }
}

function acquireLock() {
  const p = lockPath()
  for (let i = 0; i < 3; i++) {
    try {
      const fd = openSync(p, "wx")
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
      } finally {
        closeSync(fd)
      }
      return true
    } catch (e) {
      if (e.code !== "EEXIST") return false
      if (rebuildRunning()) return false
      try {
        unlinkSync(p)
      } catch {}
    }
  }
  return false
}

function releaseLock() {
  try {
    const l = JSON.parse(readFileSync(lockPath(), "utf8"))
    if (l.pid === process.pid) unlinkSync(lockPath())
  } catch {}
}

let running = null

// 进程内入口（测试与兼容用）；真正干活的是 runRebuildWorker。
export function startRebuild(opts = {}) {
  if (running) return running
  running = runRebuildWorker(opts).finally(() => {
    running = null
  })
  return running
}

export async function runRebuildWorker(opts = {}) {
  const mf = ensureStore()
  if (!acquireLock()) return { ok: true, busy: true, note: "另一个重建正在进行" }
  const model = mf.active.model || null
  const run = typeof opts.run === "function" ? opts.run : runIndex
  const inactivityMs = Number(opts.inactivityMs) || 15 * 60_000
  const deadlineMs = Number(opts.deadlineMs) || 60 * 60_000
  let snapshot = {
    kind: "rebuild",
    model,
    state: "running",
    phase: "enumerating",
    done: 0,
    total: 0,
    chunks: 0,
    failed: 0,
    startedAt: isoOf(Date.now()),
    updatedAt: isoOf(Date.now()),
    error: "",
  }

  const publish = (patch = {}) => {
    snapshot = { ...snapshot, ...patch, updatedAt: isoOf(Date.now()) }
    setLiveJob(snapshot)
    publishStore(ensureStore())
  }

  // 结果留在清单里：宿主之后重启、状态文件被刷新，页面仍然能看到上次失败。
  const remember = (result) => {
    try {
      updateManifest((mf) => {
        mf.lastBuildResult = { at: isoOf(Date.now()), ...result }
      })
    } catch {}
  }

  publish()
  // 卡在一个大块/一次慢请求里时，也隔几秒写一次，页面不会以为死了。
  const beat = setInterval(() => publish({}), 5000)

  // 兜底：15 分钟没有新会话、或整场超过 1 小时，就停下报错。
  // 单次请求已有 30s 超时、读会话 60s；这一层防的是「卡在某个 await 里」。
  const STALLED = Symbol("stalled")
  let lastAdvance = Date.now()
  let stallReason = ""
  let settle = null
  const stalled = new Promise((resolve) => {
    settle = resolve
  })
  const watchdog = setInterval(() => {
    const idle = Date.now() - lastAdvance
    if (idle > inactivityMs) {
      stallReason = `${Math.max(1, Math.round(idle / 60_000))} 分钟没有进展，已停止本次重建`
      settle(STALLED)
    }
  }, Math.max(20, Math.min(15_000, Math.floor(inactivityMs / 3))))
  const deadline = setTimeout(() => {
    stallReason = "整场重建超过 1 小时，已停止"
    settle(STALLED)
  }, deadlineMs)
  let last = 0

  try {
    const job = run({
      full: opts.full !== false,
      onProgress(_d, _n, s) {
        lastAdvance = Date.now()
        const now = Date.now()
        if (now - last < 600) return
        last = now
        publish({
          phase: "embedding",
          done: s.processed,
          total: s.total,
          chunks: s.chunks,
          failed: s.errors.length,
        })
      },
    })
    // 不再等待时（看门狗先结束），它之后的拒绝不该冒成 unhandled。
    job.catch(() => {})
    const out = await Promise.race([job, stalled])
    if (out === STALLED) {
      const msg = stallReason || "重建已停止"
      remember({ ok: false, failed: 0, error: msg, sessions: 0, chunks: snapshot.chunks })
      publish({ state: "failed", phase: "done", error: msg })
      return { ok: false, error: msg }
    }

    const errors = Array.isArray(out.errors) ? out.errors : []
    if (out.aborted || errors.length) {
      const msg = out.aborted
        ? errors[errors.length - 1] || "连续失败，已停止"
        : `${errors.length} 个会话失败，第一个：${errors[0]}`
      remember({ ok: false, failed: errors.length, error: msg, sessions: out.sessions || 0, chunks: out.chunks || 0 })
      publish({
        state: "failed",
        phase: "done",
        done: out.processed ?? snapshot.done,
        total: out.total || snapshot.total,
        chunks: out.chunks,
        failed: errors.length,
        error: msg,
      })
      return { ok: false, error: msg, ...out }
    }

    remember({ ok: true, failed: 0, error: "", sessions: out.sessions || 0, chunks: out.chunks || 0 })
    publish({
      state: "done",
      phase: "done",
      done: out.total || snapshot.done,
      total: out.total || snapshot.total,
      chunks: out.chunks,
      failed: 0,
      error: "",
    })
    return { ok: true, ...out }
  } catch (e) {
    const msg = String(e?.message || e)
    remember({ ok: false, failed: 0, error: msg, sessions: 0, chunks: 0 })
    publish({ state: "failed", phase: "done", error: msg })
    return { ok: false, error: msg }
  } finally {
    clearInterval(beat)
    clearInterval(watchdog)
    clearTimeout(deadline)
    releaseLock()
  }
}
