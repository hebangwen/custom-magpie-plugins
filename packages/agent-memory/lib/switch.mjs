// 换嵌入模型时的原子切换。
//
// 步骤：在 generations/ 下新建一代 → 把当前一代的每个会话用新模型重新嵌入
// 写进新代 → 全部写完后清单一次激活（active 指过去）。任何时刻：
//   • 检索只读 active 这一代、只用一个模型；
//   • 没切完，老索引照常服务，不会半新半旧；
//   • 进程被重启/杀掉，新代留在那里，下次从已写好的会话继续。
//
// 进度写进清单（pending）和 page/status.js（页面轮询），命令行和 MCP 工具
// 也读同一份。切换与索引、命令行的并发用 switch.lock 挡；清单的读改写由
// manifest.mjs 的 index.lock 串起来。

import { readFileSync, openSync, closeSync, writeSync, unlinkSync, readdirSync } from "node:fs"
import { join } from "node:path"
import {
  ensureStore,
  activeDir,
  beginPending,
  updatePending,
  activatePending,
  discardPending,
  gcGenerations,
  storeRoot,
} from "./manifest.mjs"
import { listSidecars, writeSidecar, invalidate, refreshActiveStats } from "./store.mjs"
import { embedTexts, embedConfig, embedConfigFor } from "./embed.mjs"
import { getConfig } from "./config.mjs"
import { publishStore } from "./status.mjs"
import { isoOf, ensureDir, f32ToB64 } from "./util.mjs"

// ---- 跨进程锁 ---------------------------------------------------------------

function lockPath() {
  return join(storeRoot(), "switch.lock")
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === "EPERM"
  }
}

function lockHeld() {
  try {
    const l = JSON.parse(readFileSync(lockPath(), "utf8"))
    if (!l || !l.pid) return false
    if (Date.now() - Number(l.at || 0) > 6 * 3600_000) return false
    if (l.pid === process.pid && !running) return false
    return alive(l.pid)
  } catch {
    return false
  }
}

function acquire() {
  ensureDir(storeRoot())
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
      if (e.code !== "EEXIST") return true
      if (!lockHeld()) {
        try {
          unlinkSync(p)
        } catch {}
        continue
      }
      return false
    }
  }
  return false
}

function release() {
  try {
    const l = JSON.parse(readFileSync(lockPath(), "utf8"))
    if (l.pid === process.pid) unlinkSync(lockPath())
  } catch {}
}

// ---- 进度 -------------------------------------------------------------------

let running = null
let lastPersist = 0

export function isBusy() {
  return running !== null || lockHeld()
}

export function switchProgress() {
  const mf = ensureStore()
  const p = mf.pending
  const pct = p && p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0
  return {
    active: {
      model: mf.active.model || null,
      sessions: mf.active.sessions || 0,
      chunks: mf.active.chunks || 0,
      dim: mf.active.dim || 0,
    },
    pending: p
      ? {
          model: p.model,
          done: p.done || 0,
          total: p.total || 0,
          chunks: p.chunks || 0,
          failed: p.failed || 0,
          state: p.state || "running",
          pct,
          error: p.error || "",
        }
      : null,
    busy: isBusy(),
  }
}

// ---- 任务 -------------------------------------------------------------------

export function startSwitch(opts = {}) {
  if (running) return running
  running = runSwitch(opts)
    .catch((e) => ({ ok: false, error: String(e?.message || e), ...switchProgress() }))
    .finally(() => {
      running = null
    })
  return running
}

// 开机时调用：配置里的模型和当前索引不一致就自动切；已经在切就续上。
// 不 await——插件工厂要立刻返回工具（宿主给加载 20 秒的上限）。
export function autoSwitch(opts = {}) {
  const mf = ensureStore()
  const cfg = embedConfig()
  const target = cfg.gatewayModel
  if (!target) return null
  const embed = typeof opts.embed === "function" ? opts.embed : undefined
  if (mf.pending && mf.pending.model !== target) {
    publishStore(discardPending())
  }
  const now = ensureStore()
  if (now.pending && now.pending.model === target) {
    // 上次没跑完（可能是 --full 的重嵌）：接着跑
    return startSwitch({ target, url: cfg.gateway, force: now.active.model === target, embed })
  }
  if (now.active.model === target) {
    publishStore(now)
    return null
  }
  return startSwitch({ target, url: cfg.gateway, embed })
}

async function runSwitch(opts = {}) {
  const base = embedConfig()
  const target = String(opts.target || base.gatewayModel || "").trim()
  const url = String(opts.url || base.gateway || "").replace(/\/+$/, "")
  if (!target) return { ok: false, error: "没有目标嵌入模型" }
  const budget = Number(opts.budgetMs) || 0
  const limit = Number(opts.limit) || 0
  const force = !!opts.force
  const embed = typeof opts.embed === "function" ? opts.embed : (texts, cfg) => embedTexts(texts, { config: cfg })
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null
  const started = Date.now()

  if (!acquire()) return { ok: true, busy: true, ...switchProgress() }

  try {
    let mf = ensureStore()

    // 配置又回到了当前索引的模型：取消进行中的切换，什么都不换。
    if (!force && mf.active.model === target) {
      if (mf.pending) {
        mf = discardPending()
        publishStore(mf)
      }
      return { ok: true, switched: false, model: target, active: switchProgress().active }
    }

    // 进行中的切换属于别的模型：丢掉重来（老索引一直没动）。
    if (mf.pending && mf.pending.model !== target) {
      mf = discardPending()
      publishStore(mf)
    }

    let pending = mf.pending
    if (!pending) {
      const rc = getConfig()
      mf = beginPending({ model: target, url, chunkSize: rc.chunkSize, chunkOverlap: rc.chunkOverlap })
      pending = mf.pending
      publishStore(mf)
    }
    if (!pending) return { ok: false, error: "没能登记这次切换" }

    const srcDir = activeDir(mf)
    const dstDir = join(storeRoot(), pending.dir)
    const list = listSidecars({ dir: srcDir })
    const total = list.length

    // 已经写好的（上次中断留下的）直接复用。
    const doneRel = new Set()
    let chunks = 0
    let dim = 0
    for (const { file, data } of list) {
      const rel = relOf(srcDir, file)
      const staged = readStaged(dstDir, rel)
      if (validStaged(staged, data, target)) {
        doneRel.add(rel)
        chunks += (staged.chunks || []).length
        if (!dim && staged.dim) dim = staged.dim
      }
    }

    const emit = (patch, forceWrite = false) => {
      const now = Date.now()
      if (!forceWrite && now - lastPersist < 800) return null
      lastPersist = now
      const next = updatePending(pending.id, patch)
      if (next) {
        publishStore(next)
        if (onProgress) {
          try {
            onProgress({ model: target, done: patch.done || 0, total, chunks: patch.chunks || 0, state: "running" })
          } catch {}
        }
      }
      return next
    }

    emit({ total, done: doneRel.size, chunks, dim, state: "running", error: "" }, true)

    if (!total) {
      // 空库：直接激活一代空的，不必调接口。
      const active = activatePending(pending.id, { dim: 0, sessions: 0, chunks: 0 })
      if (!active) throw new Error("清单在切换过程中被改动，未激活")
      invalidate()
      publishStore(ensureStore())
      return { ok: true, switched: true, model: target, sessions: 0, chunks: 0, elapsedMs: Date.now() - started }
    }

    const cfg = embedConfigFor(target, url || base.gateway)

    const doneAtStart = doneRel.size
    for (const { file, data } of list) {
      const rel = relOf(srcDir, file)
      if (doneRel.has(rel)) continue
      if (limit && doneRel.size - doneAtStart >= limit) {
        emit({ total, done: doneRel.size, chunks, dim, state: "running" }, true)
        return { ok: true, truncated: true, model: target, done: doneRel.size, total, chunks, elapsedMs: Date.now() - started }
      }
      if (budget && Date.now() - started > budget) {
        emit({ total, done: doneRel.size, chunks, dim, state: "running" }, true)
        return { ok: true, truncated: true, model: target, done: doneRel.size, total, chunks, elapsedMs: Date.now() - started }
      }
      const out = await stageOne({ data, dstDir, target, embed, cfg })
      doneRel.add(rel)
      chunks += out.chunks
      if (!dim && out.dim) dim = out.dim
      emit({ total, done: doneRel.size, chunks, dim, state: "running" }, false)
    }

    // 收尾：切换期间可能有新索引进来的会话，补上；最多再兜三轮。
    let fresh = list
    for (let pass = 0; pass < 3; pass++) {
      fresh = listSidecars({ dir: srcDir })
      const missing = []
      for (const { file, data } of fresh) {
        const rel = relOf(srcDir, file)
        if (!validStaged(readStaged(dstDir, rel), data, target)) missing.push({ file, data, rel })
      }
      if (!missing.length) {
        if (!pruneStaged(dstDir, fresh, srcDir)) throw new Error("清理新代的多余文件失败")
        break
      }
      if (pass === 2) {
        throw new Error(`还有 ${missing.length} 个会话没能写进新的一代，先不切换`)
      }
      for (const { data, rel } of missing) {
        if (budget && Date.now() - started > budget) {
          emit({ total, done: doneRel.size, chunks, dim, state: "running" }, true)
          return { ok: true, truncated: true, model: target, done: doneRel.size, total, chunks, elapsedMs: Date.now() - started }
        }
        const out = await stageOne({ data, dstDir, target, embed, cfg })
        doneRel.add(rel)
        chunks += out.chunks
        if (!dim && out.dim) dim = out.dim
        emit({ total, done: doneRel.size, chunks, dim, state: "running" }, false)
      }
    }

    // 以新代里实际的内容为准：切换期间被删掉的会话不该复活，块数也重新算。
    const staged = listSidecars({ dir: dstDir })
    if (staged.length !== fresh.length) throw new Error("切换期间索引有变化，本次不激活，下次续跑")
    let finalChunks = 0
    let finalDim = dim
    for (const { data } of staged) {
      finalChunks += (data.chunks || []).length
      if (!finalDim && data.dim) finalDim = data.dim
    }
    const active = activatePending(pending.id, { dim: finalDim, sessions: staged.length, chunks: finalChunks })
    if (!active) throw new Error("清单在切换过程中被改动，未激活")
    // 激活之后再补一次：从收尾清点到激活之间跑进来的索引（以及任何漏网的
    // 会话）写进新代。这一步失败也不回滚——新代至少是完整的旧集合。
    try {
      const after = ensureStore()
      const added = await catchUp({
        fromDir: join(storeRoot(), after.previous.dir),
        toDir: join(storeRoot(), active.dir),
        target,
        embed,
        cfg,
        budget,
        started,
      })
      if (added) {
        invalidate()
        refreshActiveStats()
      }
    } catch {}
    invalidate()
    const settled = ensureStore()
    gcGenerations(settled)
    publishStore(settled)
    return {
      ok: true,
      switched: true,
      from: mf.active.model,
      model: target,
      sessions: staged.length,
      chunks: finalChunks,
      elapsedMs: Date.now() - started,
    }
  } catch (e) {
    const msg = String(e?.message || e)
    try {
      const mf = ensureStore()
      if (mf.pending) {
        const next = updatePending(mf.pending.id, { state: "failed", error: msg })
        if (next) publishStore(next)
      }
    } catch {}
    return { ok: false, error: msg, model: target, ...switchProgress() }
  } finally {
    release()
  }
}

// 激活后用旧代对照新代，把漏掉的会话补进新代（用新模型）。
async function catchUp({ fromDir, toDir, target, embed, cfg, budget, started }) {
  let added = 0
  for (const { file, data } of listSidecars({ dir: fromDir })) {
    const rel = relOf(fromDir, file)
    if (validStaged(readStaged(toDir, rel), data, target)) continue
    await stageOne({ data, dstDir: toDir, target, embed, cfg })
    added++
  }
  return added
}

function relOf(root, file) {
  return file.slice(root.length).replace(/^[/\\]+/, "")
}

function readStaged(dir, rel) {
  try {
    return JSON.parse(readFileSync(join(dir, rel), "utf8"))
  } catch {
    return null
  }
}

function validStaged(staged, data, target) {
  if (!staged) return false
  if (staged.model !== target) return false
  if (staged.agent !== data.agent || staged.sessionId !== data.sessionId) return false
  if (staged.sig !== data.sig) return false
  const a = Array.isArray(data.chunks) ? data.chunks.length : 0
  const b = Array.isArray(staged.chunks) ? staged.chunks.length : 0
  if (a !== b) return false
  for (const c of staged.chunks || []) if (!c || typeof c.v !== "string" || !c.v) return false
  return true
}

// 把一个已存的边车用新模型写进目标代。索引期间切换恰好完成时，用它把
// 刚写进旧代的新会话补到新代里，别丢。
export async function stageSidecar(data, { dir, model, cfg, embed } = {}) {
  return stageOne({
    data,
    dstDir: dir,
    target: model,
    embed: embed || ((texts, c) => embedTexts(texts, { config: c })),
    cfg: cfg || { ...embedConfig(), gatewayModel: model },
  })
}

async function stageOne({ data, dstDir, target, embed, cfg }) {
  const chunks = Array.isArray(data.chunks) ? data.chunks : []
  let vectors = []
  if (chunks.length) {
    const header = `[${data.agent}] ${data.ts || ""} cwd=${data.cwd || ""}`
    vectors = await embed(chunks.map((c) => `${header}\n${c.t}`), cfg)
    if (!Array.isArray(vectors) || vectors.length !== chunks.length) {
      throw new Error(`嵌入数量不符：期望 ${chunks.length}，得到 ${vectors && vectors.length}`)
    }
  }
  const next = {
    ...data,
    model: target,
    dim: vectors[0]?.length || 0,
    chunks: chunks.map((c, i) => ({ i: c.i ?? i, t: c.t, v: f32ToB64(vectors[i]) })),
    reembeddedAt: isoOf(Date.now()),
  }
  writeSidecar(data.agent, data.sessionId, next, { dir: dstDir })
  return { chunks: next.chunks.length, dim: next.dim }
}

// 新代里不属于当前一代的多余边车（会话被删掉时）清掉，别让旧会话复活。
function pruneStaged(dstDir, fresh, srcDir) {
  const keep = new Set(fresh.map(({ file }) => relOf(srcDir, file)))
  let ok = true
  for (const file of walkJson(dstDir)) {
    const rel = relOf(dstDir, file)
    if (rel === "meta.json") continue
    if (keep.has(rel)) continue
    try {
      unlinkSync(file)
    } catch {
      ok = false
    }
  }
  return ok
}

function walkJson(dir) {
  const out = []
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    let ents
    try {
      ents = readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of ents) {
      const p = join(cur, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (e.isFile() && p.endsWith(".json")) out.push(p)
    }
  }
  return out
}
