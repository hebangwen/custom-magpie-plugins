// 索引的版本清单（index.json）：哪一份边车目录在提供服务，哪一份正在
// 重建。换嵌入模型时不能让旧向量和新查询向量混在一起——所以重建写进一个
// 新的「代」目录，全部完成后才把 active 指过去。清单本身用临时文件 +
// rename 原子替换，且所有改动都在 index.lock 下做读-改-写：并发跑索引、
// 跑切换、跑命令行的任意一方都不会把别人的字段写回去。
//
// 布局（~/.config/magpie/agent-memory/）：
//   index.json                 清单：active / previous / pending
//   sessions/                  第一代（历史布局，迁移后仍是默认的一代）
//   generations/<id>/          换模型时新建的一代，内含 meta.json + 边车
//
// active.dir 是相对 memoryDir() 的路径，可能是 "sessions"，也可能是
// "generations/gen-…"。previous 留一代用于回滚，再上一代在下一次切换时清掉。

import { existsSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, openSync, closeSync, writeSync, statSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { memoryDir, ensureDir, isoOf, walkFiles } from "./util.mjs"

export const MANIFEST_V = 2
export const LEGACY_DIR = "sessions"

export function storeRoot() {
  return memoryDir()
}

export function manifestPath() {
  return join(storeRoot(), "index.json")
}

export function generationsDir() {
  return join(storeRoot(), "generations")
}

// ---- 互斥：index.lock -------------------------------------------------------
//
// 清单的每次改动都是「读最新的 → 改自己那几个字段 → 原子写回」。抢不到锁
// 时最多等 1.6 秒；等不到就照常写（rename 仍是原子的，只是可能丢一次别人
// 的更新），宁可慢一点，也不让一条命令卡死。

const sleepCell = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms)
}

export function withManifestLock(fn) {
  ensureDir(storeRoot())
  const p = join(storeRoot(), "index.lock")
  let fd = null
  for (let i = 0; i < 80 && fd === null; i++) {
    try {
      fd = openSync(p, "wx")
    } catch (e) {
      if (e.code !== "EEXIST") break
      try {
        if (Date.now() - statSync(p).mtimeMs > 10_000) {
          unlinkSync(p)
          continue
        }
      } catch {}
      sleepSync(20)
    }
  }
  if (fd !== null) {
    try {
      writeSync(fd, String(process.pid))
    } catch {}
  }
  try {
    return fn()
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
      try {
        unlinkSync(p)
      } catch {}
    }
  }
}

// ---- 读 / 写 ---------------------------------------------------------------

export function readManifest() {
  try {
    const m = JSON.parse(readFileSync(manifestPath(), "utf8"))
    if (m && m.v === MANIFEST_V && m.active && m.active.dir) return m
  } catch {
    /* 没有或读坏了：按空库迁移 */
  }
  return null
}

export function writeManifest(mf) {
  ensureDir(storeRoot())
  mf.v = MANIFEST_V
  mf.updatedAt = isoOf(Date.now())
  const p = manifestPath()
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  writeFileSync(tmp, JSON.stringify(mf, null, 2))
  renameSync(tmp, p)
  return mf
}

// 扫一份边车目录：会话数、块数、维度，以及各 model 的会话数。
// 只在迁移和少量收尾时调用（要解析全部边车）。
export function scanDir(dir) {
  const out = { sessions: 0, chunks: 0, dim: 0, models: {} }
  if (!existsSync(dir)) return out
  for (const file of walkFiles(dir, (p) => p.endsWith(".json"))) {
    let d
    try {
      d = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      continue
    }
    if (!d || !d.agent || !d.sessionId) continue
    out.sessions++
    out.chunks += Array.isArray(d.chunks) ? d.chunks.length : 0
    if (!out.dim && d.dim) out.dim = d.dim
    const model = String(d.model || "")
    if (model) out.models[model] = (out.models[model] || 0) + 1
  }
  return out
}

export function dominantModel(models) {
  let best = null
  let n = 0
  for (const [model, count] of Object.entries(models || {})) {
    if (count > n) {
      best = model
      n = count
    }
  }
  return best
}

function initFromLegacy() {
  const dir = join(storeRoot(), LEGACY_DIR)
  const info = scanDir(dir)
  return writeManifest({
    v: MANIFEST_V,
    active: {
      id: "legacy",
      dir: LEGACY_DIR,
      model: dominantModel(info.models) || null,
      url: null,
      dim: info.dim || 0,
      sessions: info.sessions,
      chunks: info.chunks,
      chunkSize: null,
      chunkOverlap: null,
      createdAt: null,
      activatedAt: isoOf(Date.now()),
    },
    previous: null,
    pending: null,
    lastBuild: 0,
    lastBuildResult: null,
  })
}

// 第一次运行时把老布局认成第一代；已有清单就直接返回。
export function ensureStore() {
  const mf = readManifest()
  if (mf) return mf
  return withManifestLock(() => readManifest() || initFromLegacy())
}

// 在锁里读最新清单、做一次改动、写回。fn 返回什么就返回什么。
export function updateManifest(fn) {
  return withManifestLock(() => {
    const mf = readManifest() || initFromLegacy()
    const out = fn(mf)
    writeManifest(mf)
    return out === undefined ? mf : out
  })
}

export function activeDir(mf) {
  return join(storeRoot(), mf.active.dir)
}

export function generationDir(id) {
  return join(generationsDir(), id)
}

// ---- 代 --------------------------------------------------------------------

// 新的一代：目录 + meta.json，先不激活。
export function createGeneration({ model, url, chunkSize, chunkOverlap }) {
  const id = `gen-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const dir = join("generations", id)
  const abs = join(storeRoot(), dir)
  ensureDir(abs)
  writeFileSync(
    join(abs, "meta.json"),
    JSON.stringify({ v: MANIFEST_V, id, model, url: url || null, chunkSize, chunkOverlap, createdAt: isoOf(Date.now()) }, null, 2),
  )
  return { id, dir }
}

// 只清理 generations/ 下的代；sessions/ 是历史布局，永远不动。
// 清掉清单没提到的代目录（进程在登记/激活之间被杀留下的孤儿）。
// 只在持有 switch.lock 时调用，别和正在进行的一次切换抢目录。
export function gcGenerations(mf) {
  const keep = new Set()
  for (const key of ["active", "previous", "pending"]) {
    const dir = mf && mf[key] && mf[key].dir
    if (dir && dir.startsWith("generations/")) keep.add(dir.slice("generations/".length))
  }
  let ents = []
  try {
    ents = readdirSync(generationsDir(), { withFileTypes: true })
  } catch {
    return 0
  }
  let removed = 0
  for (const e of ents) {
    if (!e.isDirectory() || keep.has(e.name)) continue
    if (discardGeneration("generations/" + e.name)) removed++
  }
  return removed
}

export function discardGeneration(dirRel) {
  if (!dirRel || !dirRel.startsWith("generations/")) return false
  const abs = join(storeRoot(), dirRel)
  if (!abs.startsWith(generationsDir())) return false
  try {
    rmSync(abs, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

// 登记一次切换（同一时间只有一份 pending）。已有的 pending 会被丢弃。
export function beginPending({ model, url, chunkSize, chunkOverlap }) {
  return updateManifest((mf) => {
    if (mf.pending) discardGeneration(mf.pending.dir)
    const { id, dir } = createGeneration({ model, url, chunkSize, chunkOverlap })
    mf.pending = {
      id,
      dir,
      model,
      url: url || null,
      chunkSize: chunkSize ?? null,
      chunkOverlap: chunkOverlap ?? null,
      startedAt: isoOf(Date.now()),
      updatedAt: isoOf(Date.now()),
      total: 0,
      done: 0,
      skipped: 0,
      failed: 0,
      chunks: 0,
      dim: 0,
      state: "running",
      error: "",
    }
    return mf
  })
}

// 更新进行中的切换；如果它已经被别的进程换掉/取消，返回 null。
export function updatePending(id, patch) {
  return updateManifest((mf) => {
    if (!mf.pending || mf.pending.id !== id) return null
    Object.assign(mf.pending, patch, { updatedAt: isoOf(Date.now()) })
    return mf
  })
}

// 激活：只在 staging 完整时调用。清单一次写入生效，读方要么看到旧代，
// 要么看到新代，不会看到半份。
export function activatePending(id, { dim, sessions, chunks } = {}) {
  return updateManifest((mf) => {
    if (!mf.pending || mf.pending.id !== id) return null
    const pending = mf.pending
    const next = {
      id: pending.id,
      dir: pending.dir,
      model: pending.model,
      url: pending.url || null,
      dim: Number(dim) || Number(pending.dim) || 0,
      sessions: Number(sessions) || 0,
      chunks: Number(chunks) || 0,
      chunkSize: pending.chunkSize ?? null,
      chunkOverlap: pending.chunkOverlap ?? null,
      createdAt: pending.startedAt || null,
      activatedAt: isoOf(Date.now()),
    }
    // 留一代回滚，再上一代清掉
    if (mf.previous && mf.previous.dir !== next.dir) discardGeneration(mf.previous.dir)
    mf.previous = mf.active
    mf.active = next
    mf.pending = null
    return next
  })
}

// 丢掉进行中的切换（取消，或配置又改回去了）。
export function discardPending() {
  return updateManifest((mf) => {
    if (!mf.pending) return mf
    discardGeneration(mf.pending.dir)
    mf.pending = null
    return mf
  })
}

// 写回 active 的规模；扫描在锁外做，写回前再确认还是同一代。
export function updateActiveStats(stats) {
  return updateManifest((mf) => {
    if (!stats || stats.dir !== mf.active.dir) return mf
    mf.active.sessions = stats.sessions
    mf.active.chunks = stats.chunks
    if (stats.dim) mf.active.dim = stats.dim
    return mf
  })
}
