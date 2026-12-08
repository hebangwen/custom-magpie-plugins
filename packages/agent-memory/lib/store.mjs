// 索引存储：每个会话一个 JSON 边车文件（向量以 base64 内联），
// 查询时把全部边车读进内存做余弦检索。
//
// 选这个方案而不是 sqlite/向量库，是为了：
//   • 插件在 bun 宿主里零依赖可跑（不装 native 模块）；
//   • 增量索引简单——边车自带来源签名，没变的会话直接跳过；
//   • 可读可调试——一个会话一个文件，出问题能直接看。
//
// 从 v2 起，边车属于某一「代」：清单（manifest.mjs）指着当前提供服务的那
// 一份目录。换嵌入模型时重建写进新的一代，完成后清单原子切换——所以
//   • 检索只会读到同一种模型的向量（清单里的 active.model 说了算，不是配置）；
//   • 切换进行中，老的一代照常服务，不会出现半新半旧的库。

import { existsSync, readFileSync, writeFileSync, renameSync, statSync, unlinkSync } from "node:fs"
import { join, dirname } from "node:path"
import { memoryDir, ensureDir, walkFiles, safeName, b64ToF32, f32ToB64 } from "./util.mjs"
import { embedTexts, embedConfig, embedConfigFor } from "./embed.mjs"
import { getConfig } from "./config.mjs"
import { ensureStore, activeDir, scanDir, updateActiveStats } from "./manifest.mjs"

export function sessionsDir() {
  return activeDir(ensureStore())
}

export function sidecarPath(agent, sessionId, dir) {
  return join(dir || sessionsDir(), safeName(agent), `${safeName(sessionId)}.json`)
}

function writeJsonAtomic(p, data) {
  ensureDir(dirname(p))
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  writeFileSync(tmp, JSON.stringify(data))
  renameSync(tmp, p)
}

export function readSidecar(agent, sessionId, opts = {}) {
  const p = sidecarPath(agent, sessionId, opts.dir)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, "utf8"))
  } catch {
    return null
  }
}

export function writeSidecar(agent, sessionId, data, opts = {}) {
  const p = sidecarPath(agent, sessionId, opts.dir)
  writeJsonAtomic(p, data)
  if (!opts.dir || opts.dir === sessionsDir()) invalidate()
  return p
}

export function deleteSidecar(agent, sessionId, opts = {}) {
  const p = sidecarPath(agent, sessionId, opts.dir)
  if (existsSync(p)) {
    try {
      unlinkSync(p)
      if (!opts.dir || opts.dir === sessionsDir()) invalidate()
    } catch {}
  }
}

// 枚举全部边车（不解析向量），供 re-embed 复用已存的分块文本。
export function listSidecars({ agents, dir } = {}) {
  const root = dir || sessionsDir()
  const files = walkFiles(root, (p) => p.endsWith(".json"))
  const out = []
  for (const f of files) {
    let data
    try {
      data = JSON.parse(readFileSync(f, "utf8"))
    } catch {
      continue
    }
    if (!data || !data.agent || !data.sessionId) continue
    if (agents && agents.length && !agents.includes(data.agent)) continue
    out.push({ file: f, data })
  }
  return out
}

// ---- 内存缓存 ---------------------------------------------------------------

let cache = null

export function invalidate() {
  cache = null
}

function dirSignature(files) {
  const parts = []
  for (const f of files.slice().sort()) {
    try {
      const st = statSync(f)
      parts.push(`${f}:${st.size}:${Math.round(st.mtimeMs)}`)
    } catch {}
  }
  return parts.join("|")
}

// 把所有边车加载成可检索的条目；目录、模型或文件没变就复用缓存。
// 和 active.model 不一致的边车会被跳过（并计数），绝不混进同一次余弦检索。
export function loadIndex({ force = false } = {}) {
  const mf = ensureStore()
  const dir = activeDir(mf)
  const want = mf.active.model || ""
  const files = walkFiles(dir, (p) => p.endsWith(".json"))
  const sig = `${dir}|${want}|${files.length}|${dirSignature(files)}`
  if (cache && cache.sig === sig && !force) return cache

  const items = []
  const models = {}
  let dim = 0
  let sessions = 0
  let mismatched = 0
  for (const f of files) {
    let data
    try {
      data = JSON.parse(readFileSync(f, "utf8"))
    } catch {
      continue
    }
    if (!data || !data.agent || !data.sessionId) continue
    if (want && data.model !== want) {
      mismatched++
      continue
    }
    sessions++
    models[data.model || ""] = (models[data.model || ""] || 0) + 1
    if (data.dim) dim = data.dim
    for (const ch of data.chunks || []) {
      let vec
      try {
        vec = b64ToF32(ch.v)
      } catch {
        continue
      }
      let norm = 0
      for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i]
      items.push({
        id: `${data.agent}:${data.sessionId}:${ch.i}`,
        agent: data.agent,
        sessionId: data.sessionId,
        cwd: data.cwd || "",
        ts: data.ts || "",
        sourceFile: data.sourceFile || "",
        text: ch.t || "",
        vec,
        norm: Math.sqrt(norm) || 1,
      })
    }
  }
  cache = { sig, items, dim, sessions, files: files.length, model: want, url: mf.active.url || "", mismatched, models }
  return cache
}

// ---- 检索 -------------------------------------------------------------------

function cosine(q, qnorm, item) {
  let dot = 0
  const a = q
  const b = item.vec
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) dot += a[i] * b[i]
  return dot / (qnorm * item.norm)
}

// 把一段纯文本切成展示用片段（不打断词太多）。
function snippet(text, n = 360) {
  const t = text.replace(/\s+/g, " ").trim()
  return t.length > n ? t.slice(0, n) + "…" : t
}

// 用「索引所属的模型」向量化查询，而不是配置里现在的模型：切换没完成时
// 老索引仍然可用，不会拿新模型的查询向量去比老向量。
async function embedQuery(text, idx, opts = {}) {
  if (typeof opts.embed === "function") {
    const [v] = await opts.embed([text], idx)
    return v
  }
  const cfg = embedConfig()
  const model = idx.model || cfg.gatewayModel
  // 官方兜底只在「内置默认模型」时成立；换过模型名时兜底到 BAAI/bge-m3
  // 只会把两种向量混起来，所以 embedConfigFor 会把它关掉。
  const tries = []
  if (idx.url) tries.push(embedConfigFor(model, idx.url))
  if (cfg.gateway !== idx.url) tries.push(embedConfigFor(model, cfg.gateway))
  let last = null
  for (const c of tries) {
    try {
      const [v] = await embedTexts([text], { config: c, signal: opts.signal })
      return v
    } catch (e) {
      last = e
    }
  }
  throw new Error(`用索引的模型 ${model} 向量化查询失败：${last?.message || last}`)
}

export async function search(query, opts = {}) {
  const base = getConfig()
  const k = Math.max(1, Math.min(50, Number(opts.k) || base.k || 8))
  const minScore = Number(opts.minScore ?? base.minScore) || 0
  const idx = loadIndex()
  const model = idx.model || embedConfig().gatewayModel
  if (!idx.items.length) {
    return {
      results: [],
      matched: 0,
      model,
      dim: idx.dim,
      skippedMismatched: idx.mismatched,
      note: idx.mismatched
        ? `索引里有 ${idx.mismatched} 个会话是别的模型，和当前索引模型 ${model} 不一致；等模型切换完成后才会参与检索。`
        : "索引为空，先运行 memory_index 建立索引",
    }
  }

  const qv = await embedQuery(query, idx, opts)
  if (idx.dim && qv.length !== idx.dim) {
    return {
      results: [],
      matched: 0,
      model,
      dim: idx.dim,
      skippedMismatched: idx.mismatched,
      note: `查询向量是 ${qv.length} 维，索引是 ${idx.dim} 维（模型 ${model}）：维度对不上，换模型后等切换完成再查。`,
    }
  }

  let qnorm = 0
  for (let i = 0; i < qv.length; i++) qnorm += qv[i] * qv[i]
  qnorm = Math.sqrt(qnorm) || 1

  const sinceMs = opts.days ? Date.now() - Number(opts.days) * 86400_000 : 0
  const wantAgent = opts.agent ? String(opts.agent).toLowerCase() : ""
  const wantCwd = opts.cwd ? String(opts.cwd) : ""

  const scored = []
  for (const it of idx.items) {
    if (wantAgent && it.agent !== wantAgent) continue
    if (wantCwd && !it.cwd.includes(wantCwd)) continue
    if (sinceMs && it.ts) {
      const t = Date.parse(it.ts)
      if (Number.isFinite(t) && t < sinceMs) continue
    }
    const score = cosine(qv, qnorm, it)
    if (minScore > 0 && score < minScore) continue
    scored.push({ it, score })
  }
  scored.sort((a, b) => b.score - a.score)
  const top = scored.slice(0, k).map(({ it, score }) => ({
    id: it.id,
    score: Number(score.toFixed(4)),
    agent: it.agent,
    sessionId: it.sessionId,
    cwd: it.cwd,
    ts: it.ts,
    snippet: snippet(it.text),
  }))
  return {
    results: top,
    matched: scored.length,
    model,
    dim: idx.dim,
    skippedMismatched: idx.mismatched,
    minScore,
  }
}

export function getById(id) {
  const idx = loadIndex()
  const it = idx.items.find((x) => x.id === id)
  if (!it) return null
  return {
    id: it.id,
    agent: it.agent,
    sessionId: it.sessionId,
    cwd: it.cwd,
    ts: it.ts,
    sourceFile: it.sourceFile,
    text: it.text,
  }
}

export function stats() {
  const mf = ensureStore()
  const idx = loadIndex()
  const byAgent = {}
  const sessionsByAgent = {}
  const seen = new Set()
  for (const it of idx.items) {
    byAgent[it.agent] = (byAgent[it.agent] || 0) + 1
    const key = it.agent + "/" + it.sessionId
    if (!seen.has(key)) {
      seen.add(key)
      sessionsByAgent[it.agent] = (sessionsByAgent[it.agent] || 0) + 1
    }
  }
  const p = mf.pending
  return {
    dir: memoryDir(),
    active: {
      dir: mf.active.dir,
      model: idx.model || null,
      dim: idx.dim,
      sessions: idx.sessions,
      chunks: idx.items.length,
      activatedAt: mf.active.activatedAt || null,
    },
    previous: mf.previous ? { model: mf.previous.model || null, sessions: mf.previous.sessions || 0, chunks: mf.previous.chunks || 0 } : null,
    pending: p
      ? {
          model: p.model,
          done: p.done || 0,
          total: p.total || 0,
          chunks: p.chunks || 0,
          failed: p.failed || 0,
          state: p.state || "running",
          updatedAt: p.updatedAt || null,
          error: p.error || "",
        }
      : null,
    dim: idx.dim,
    chunks: idx.items.length,
    sessions: idx.sessions,
    files: idx.files,
    models: idx.models,
    mismatched: idx.mismatched,
    chunksByAgent: byAgent,
    sessionsByAgent,
  }
}

// 索引跑完后刷新清单里的规模（给设置页看），顺手让检索缓存失效。
export function refreshActiveStats() {
  const mf = ensureStore()
  const info = scanDir(activeDir(mf))
  updateActiveStats({ dir: mf.active.dir, sessions: info.sessions, chunks: info.chunks, dim: info.dim })
  invalidate()
  return info
}

export { f32ToB64 }
