// 增量索引器：枚举会话 → 跳过没变的 → 解析 → 分块 → 向量化 → 写边车。
//
// budgetMs > 0 时处理到时间上限就停，返回 truncated=true，调用方可以
// 再来一次（MCP 工具单次最多 55 秒，全量建索引用 bin/index.mjs 跑）。

import { collectSessions, ALL_AGENTS } from "./sources.mjs"
import { chunkText, isoOf, f32ToB64, sha1, safeName, sanitizeText } from "./util.mjs"
import { readSidecar, writeSidecar, invalidate, refreshActiveStats } from "./store.mjs"
import { embedTexts, embedConfig, embedConfigFor } from "./embed.mjs"
import { getConfig, enabledAgents } from "./config.mjs"
import { ensureStore, activeDir, updateManifest } from "./manifest.mjs"
import { publishStore } from "./status.mjs"
import { startSwitch, stageSidecar } from "./switch.mjs"

export async function runIndex(opts = {}) {
  const rc = getConfig()
  const agents =
    Array.isArray(opts.agents) && opts.agents.length
      ? opts.agents
      : enabledAgents(rc).length
        ? enabledAgents(rc)
        : ALL_AGENTS
  const days = opts.days ?? rc.days
  const sinceMs = days ? Date.now() - Number(days) * 86400_000 : 0
  const budget = Number(opts.budgetMs) || 0
  const limit = Number(opts.limit) || 0
  const chunkSize = rc.chunkSize
  const chunkOverlap = rc.chunkOverlap
  const start = Date.now()
  // 索引永远写「当前提供服务的那一代」，并用那一代的模型：换模型的重建
  // 在后台进行时，索引继续把新会话放进老代，切换收尾时再补进新代。
  const store = ensureStore()
  const base = embedConfig()
  if (!store.active.model && !(store.active.sessions > 0)) {
    store.active.model = base.gatewayModel
    store.active.url = base.gateway
    updateManifest((mf) => {
      if (!mf.active.model && !(mf.active.sessions > 0)) {
        mf.active.model = base.gatewayModel
        mf.active.url = base.gateway
      }
    })
  }
  const dir = activeDir(store)
  const cfg = embedConfigFor(store.active.model || base.gatewayModel)

  const stats = {
    agents,
    model: cfg.gatewayModel,
    total: 0,
    indexed: 0,
    skipped: 0,
    empty: 0,
    sessions: 0,
    chunks: 0,
    processed: 0,
    errors: [],
    truncated: false,
    aborted: false,
  }

  let descriptors
  try {
    descriptors = await collectSessions({ agents, sinceMs })
  } catch (e) {
    stats.errors.push(`枚举会话失败：${e.message}`)
    return { ...stats, elapsedMs: Date.now() - start }
  }
  stats.total = descriptors.length
  const written = []
  let consecutiveEmbedFailures = 0

  // 读一个会话最多 60 秒：某个来源的 sqlite/文件卡住时，不能让整个重建挂死。
  const readWithTimeout = async (d) => {
    let timer = null
    try {
      return await Promise.race([
        d.read(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("读取超时（60s）")), 60_000)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  for (const d of descriptors) {
    if (d._error) {
      stats.errors.push(d._error)
      continue
    }
    if (limit && stats.processed >= limit) {
      stats.truncated = true
      break
    }
    if (budget && Date.now() - start > budget) {
      stats.truncated = true
      break
    }

    const existing = readSidecar(d.agent, d.sessionId, { dir })
    if (!opts.full && existing && existing.v === 1 && existing.sig === d.sig && existing.model === cfg.gatewayModel) {
      stats.skipped++
      continue
    }

    stats.processed++
    let read
    try {
      read = await readWithTimeout(d)
    } catch (e) {
      stats.errors.push(`${d.agent}/${d.sessionId}: 读取失败 ${e.message}`)
      continue
    }

    const msgs = (read.messages || []).filter((m) => m && m.text && m.text.trim())
    if (!msgs.length) {
      writeSidecar(d.agent, d.sessionId, emptySidecar(d, read, cfg), { dir })
      written.push({ agent: d.agent, sessionId: d.sessionId })
      stats.empty++
      stats.sessions++
      continue
    }

    const body = sanitizeText(msgs.map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.text}`).join("\n\n"))
    const header = `[${d.agent}] ${read.ts || ""} cwd=${read.cwd || ""}`
    const bodies = chunkText(body, chunkSize, chunkOverlap)

    let vectors
    try {
      vectors = await embedTexts(
        bodies.map((b) => `${header}\n${b}`),
        { config: cfg },
      )
    } catch (e) {
      consecutiveEmbedFailures++
      stats.errors.push(`${d.agent}/${d.sessionId}: 向量化失败 ${e.message}`)
      // 连续几次都失败，多半是上游/模型本身不可用：别把几百个会话挨个试一遍
      // 4xx（比如某个块里有非法 Unicode）是单会话的问题，跳过就行；
      // 只有连续超时/上游错误才值得停下整场。
      if (e.timeout || consecutiveEmbedFailures >= 3) {
        stats.aborted = true
        const first = stats.errors[0] || e.message
        stats.errors.push(`连续 ${consecutiveEmbedFailures} 个会话向量化失败，已停止本次重建（例如：${first}）`)
        break
      }
      continue
    }
    consecutiveEmbedFailures = 0
    const dim = vectors[0]?.length || 0
    const chunks = bodies.map((b, i) => ({ i, t: b, v: f32ToB64(vectors[i]) }))
    writeSidecar(d.agent, d.sessionId, {
      v: 1,
      agent: d.agent,
      sessionId: d.sessionId,
      cwd: read.cwd || "",
      ts: read.ts || isoOf(Date.now()),
      sourceFile: d.sourceFile,
      sig: d.sig,
      model: cfg.gatewayModel,
      dim,
      chunks,
    }, { dir })
    written.push({ agent: d.agent, sessionId: d.sessionId })
    stats.indexed++
    stats.sessions++
    stats.chunks += chunks.length
    if (typeof opts.onProgress === "function") {
      try {
        opts.onProgress(d, chunks.length, stats)
      } catch {}
    }
  }

  // 索引跑到一半切换恰好完成：这次写进旧代的新会话要补进新代，
  // 否则它们会跟着旧代一起变成 previous，从检索里消失。
  const after = ensureStore()
  // dir 是绝对路径，active.dir 是相对目录名；这里比「代有没有换」，
  // 不是比目录字符串——否则每次都会把所有会话再嵌一遍（还不在进度里）。
  if (written.length && activeDir(after) !== dir) {
    const target = after.active.model || cfg.gatewayModel
    const cfgNow = embedConfigFor(target)
    for (const w of written) {
      const data = readSidecar(w.agent, w.sessionId, { dir })
      if (!data) continue
      try {
        await stageSidecar(data, { dir: activeDir(after), model: target, cfg: cfgNow })
      } catch (e) {
        stats.errors.push(`${w.agent}/${w.sessionId}: 补进新代失败 ${e.message}`)
      }
    }
    invalidate()
  }
  refreshActiveStats()
  publishStore(ensureStore())
  return { ...stats, elapsedMs: Date.now() - start }
}

function emptySidecar(d, read, cfg) {
  return {
    v: 1,
    agent: d.agent,
    sessionId: d.sessionId,
    cwd: read.cwd || "",
    ts: read.ts || isoOf(Date.now()),
    sourceFile: d.sourceFile,
    sig: d.sig,
    model: cfg.gatewayModel,
    dim: 0,
    chunks: [],
  }
}

// ---- 重新向量化（re-embed）--------------------------------------------------
//
// 换嵌入模型时不再是「一个个原地改」，而是走 switch.mjs 的原子切换：新模型
// 的向量写进新的一代，全部完成后才激活；没切完之前检索继续用老的一代。
// 默认只跑一次预算内的量（MCP 工具 45 秒），截断了下次续跑；--full 连未过期
// 的也重嵌（修复用）。

export async function runReembed(opts = {}) {
  const cfg = embedConfig()
  const out = await startSwitch({
    target: cfg.gatewayModel,
    url: cfg.gateway,
    budgetMs: opts.budgetMs,
    limit: opts.limit,
    force: !!opts.full,
    embed: opts.embed,
    onProgress: opts.onProgress,
  })
  return { mode: "reembed", ...out }
}

// ---- 自定义记忆条目（note upsert）------------------------------------------
//
// 把一段外部文本直接写进索引（在线向量化），替代以前「手写一个边车 JSON
// 离线制作向量」的做法。同一个 id 再次调用即更新该条目（按内容签名跳过
// 未变化的重写）。

export async function upsertNote({ text, id, agent, cwd } = {}) {
  const body = sanitizeText(String(text || "").trim())
  if (!body) return { ok: false, error: "text 为空" }
  const rc = getConfig()
  const store = ensureStore()
  const base = embedConfig()
  if (!store.active.model && !(store.active.sessions > 0)) {
    store.active.model = base.gatewayModel
    store.active.url = base.gateway
    updateManifest((mf) => {
      if (!mf.active.model && !(mf.active.sessions > 0)) {
        mf.active.model = base.gatewayModel
        mf.active.url = base.gateway
      }
    })
  }
  const dir = activeDir(store)
  const cfg = embedConfigFor(store.active.model || base.gatewayModel)
  const ag = safeName(String(agent || "note").trim() || "note")
  const sid = safeName(String(id || "").trim() || `note-${sha1(body).slice(0, 12)}`)
  const sig = `note:${sha1(body)}`

  const existing = readSidecar(ag, sid, { dir })
  if (existing && existing.sig === sig && existing.model === cfg.gatewayModel) {
    return { ok: true, unchanged: true, id: `${ag}:${sid}:0`, chunks: (existing.chunks || []).length }
  }

  const ts = isoOf(Date.now())
  const header = `[${ag}] ${ts} cwd=${cwd || ""}`
  const bodies = chunkText(body, rc.chunkSize, rc.chunkOverlap)
  const vectors = await embedTexts(
    bodies.map((b) => `${header}\n${b}`),
    { config: cfg },
  )
  const chunks = bodies.map((b, i) => ({ i, t: b, v: f32ToB64(vectors[i]) }))
  writeSidecar(ag, sid, {
    v: 1,
    agent: ag,
    sessionId: sid,
    cwd: cwd || "",
    ts,
    sourceFile: "",
    sig,
    model: cfg.gatewayModel,
    dim: vectors[0]?.length || 0,
    chunks,
  }, { dir })
  invalidate()
  publishStore(ensureStore())
  return { ok: true, id: `${ag}:${sid}:0`, chunks: chunks.length, model: cfg.gatewayModel }
}
