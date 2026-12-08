// RAG 参数：默认值、清洗、以及从 plugins.json 读取页面保存的那份。
//
// 页面（magpie.page）通过 magpie.options.get/set 读写这些参数，保存在
// plugins.json 的该插件条目 options 里；插件宿主重新加载后，工具读到的
// 就是新值。命令行 bin/index.mjs 也会读同一份，保证两边一致。

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { configDir } from "./util.mjs"

export const AGENTS = ["dsh", "codex", "claude", "opencode", "openclaw", "zcode", "qoder", "workbuddy"]

export const DEFAULTS = {
  k: 8, // memory_search 默认返回条数
  chunkSize: 1800, // 每块字符数
  chunkOverlap: 200, // 相邻块重叠
  minScore: 0, // 低于此相似度的结果丢弃（0~1）
  days: 0, // 默认只看最近 N 天（0 不限）
  embedModel: "siliconflow/BAAI/bge-m3",
  embedUrl: "http://127.0.0.1:3425/v1",
  sources: Object.fromEntries(AGENTS.map((a) => [a, true])),
}

function clampInt(v, lo, hi, dflt) {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return dflt
  return Math.max(lo, Math.min(hi, n))
}
function clampNum(v, lo, hi, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.max(lo, Math.min(hi, n))
}
function str(v, dflt) {
  return typeof v === "string" && v.trim() ? v.trim() : dflt
}

export function sanitize(raw = {}) {
  const o = { ...DEFAULTS, ...(raw || {}) }
  const out = {
    k: clampInt(o.k, 1, 50, DEFAULTS.k),
    chunkSize: clampInt(o.chunkSize, 400, 6000, DEFAULTS.chunkSize),
    chunkOverlap: clampInt(o.chunkOverlap, 0, 1000, DEFAULTS.chunkOverlap),
    minScore: clampNum(o.minScore, 0, 0.99, DEFAULTS.minScore),
    days: clampInt(o.days, 0, 3650, DEFAULTS.days),
    embedModel: str(o.embedModel, DEFAULTS.embedModel),
    embedUrl: str(o.embedUrl, DEFAULTS.embedUrl).replace(/\/+$/, ""),
    sources: {},
  }
  if (out.chunkOverlap >= out.chunkSize) out.chunkOverlap = Math.floor(out.chunkSize / 4)
  const src = o.sources && typeof o.sources === "object" ? o.sources : {}
  for (const a of AGENTS) out.sources[a] = src[a] === undefined ? true : !!src[a]
  return out
}

let runtime = sanitize({})

export function applyOptions(opts) {
  runtime = sanitize(opts || {})
  return runtime
}

export function getConfig() {
  return runtime
}

// 从 plugins.json 找到本插件的条目，读它的 options。
export function loadOptionsFromDisk() {
  try {
    const list = JSON.parse(readFileSync(join(configDir(), "plugins.json"), "utf8"))
    for (const e of list.plugins || []) {
      const spec = String(e.spec || "")
      if (/(^|\/)agent-memory($|@)/.test(spec) || spec.includes("agent-memory")) {
        return e.options || {}
      }
    }
  } catch {
    /* 没有或读不到就用默认 */
  }
  return {}
}

// 启用的来源 agent 列表。
export function enabledAgents(cfg = getConfig()) {
  return AGENTS.filter((a) => cfg.sources[a])
}
