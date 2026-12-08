// 给设置页看的一份运行状态：当前索引是哪一代、什么模型、多大，以及切换
// 进行到哪一步。
//
// 页面在沙箱 iframe 里，CSP 的 connect-src 是 'none'：它 fetch 不了任何
// 东西，但可以加载自己目录下的 script。所以这里把状态写成 page/status.js
// （`globalThis.__memoryStatus = {...}`），页面用带时间戳的 <script> 轮询。
// 换掉的是同一个文件，写入走临时文件 + rename，页面永远读到完整 JSON。
//
// 插件目录不可写（只读安装）时静默失败：页面读不到就什么都不显示。

import { writeFileSync, renameSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ensureDir } from "./util.mjs"

const pageDir = join(dirname(fileURLToPath(import.meta.url)), "..", "page")

// 重建索引不是「代」的切换，没有清单里的 pending；它自己的进度放在这里，
// 和切换共用同一个 status.js。
let liveJob = null

export function setLiveJob(job) {
  liveJob = job || null
}

export function clearLiveJob() {
  liveJob = null
}

export function statusFile() {
  return process.env.MEMORY_STATUS_FILE || join(pageDir, "status.js")
}

export function publishStatus(payload) {
  const body = "globalThis.__memoryStatus = " + JSON.stringify({ ...payload, at: Date.now() }) + ";\n"
  const file = statusFile()
  try {
    ensureDir(dirname(file))
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, body)
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

// 清单 → 页面要的形状。只放模型名、数量和进度，没有密钥。
export function statusOf(mf) {
  const p = mf.pending
  const live = !p && liveJob && liveJob.state !== "done" ? liveJob : null
  const job = p
    ? { ...p, kind: p.kind || "switch" }
    : live
      ? { kind: "rebuild", ...live }
      : null
  const failed = job && job.state === "failed"
  return {
    state: job ? (failed ? "failed" : job.kind === "rebuild" ? "rebuilding" : "switching") : "idle",
    active: {
      model: mf.active.model || null,
      sessions: mf.active.sessions || 0,
      chunks: mf.active.chunks || 0,
      dim: mf.active.dim || 0,
      activatedAt: mf.active.activatedAt || null,
    },
    lastBuild: mf.lastBuildResult || null,
    pending: job
      ? {
          kind: job.kind || "switch",
          model: job.model || null,
          done: job.done || 0,
          total: job.total || 0,
          chunks: job.chunks || 0,
          failed: job.failed || 0,
          startedAt: job.startedAt || null,
          updatedAt: job.updatedAt || null,
          error: job.error || "",
          state: job.state || "running",
        }
      : null,
  }
}

export function publishStore(mf) {
  return publishStatus(statusOf(mf))
}
