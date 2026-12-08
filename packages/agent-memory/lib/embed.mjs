// 向量化：优先走本机 magpie 网关（它已配好 siliconflow/BAAI/bge-m3），
// 网关不可用时退回硅基流动官方 API（key 从环境变量或 ~/.config/siliconflow/env 读）。
//
// 这样插件不重复存 key：你能用 magpie 里那个 SiliconFlow 供应商，插件就能用。

import { readFileSync } from "node:fs"
import { expandHome, sanitizeText } from "./util.mjs"
import { getConfig } from "./config.mjs"

const DEFAULTS = {
  gateway: "http://127.0.0.1:3425/v1",
  gatewayModel: "siliconflow/BAAI/bge-m3",
  direct: "https://api.siliconflow.cn/v1",
  directModel: "BAAI/bge-m3",
}

function envFileKeys() {
  const out = {}
  const file = expandHome(process.env.MEMORY_ENV_FILE || "~/.config/siliconflow/env")
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const s = line.trim().replace(/^export\s+/, "")
      if (!s || s.startsWith("#") || !s.includes("=")) continue
      const [k, ...rest] = s.split("=")
      out[k.trim()] = rest.join("=").trim().replace(/^['"]|['"]$/g, "")
    }
  } catch {
    /* 没有这个文件也不影响网关模式 */
  }
  return out
}

export const DEFAULT_GATEWAY_MODEL = DEFAULTS.gatewayModel

// 给「索引所属的模型」用的配置：官方兜底只对内置默认模型成立。换成别的
// 模型后，兜底会拿 BAAI/bge-m3 的向量混进索引，那是错的——直接关掉。
export function embedConfigFor(model, url) {
  const cfg = embedConfig()
  const m = String(model || cfg.gatewayModel)
  return {
    ...cfg,
    gatewayModel: m,
    gateway: String(url || cfg.gateway).replace(/\/+$/, ""),
    directKey: m === DEFAULTS.gatewayModel ? cfg.directKey : "",
  }
}

export function embedConfig() {
  const fk = envFileKeys()
  const cfg = getConfig()
  const gateway = (process.env.MEMORY_EMBED_URL || cfg.embedUrl || DEFAULTS.gateway).replace(/\/+$/, "")
  const gatewayModel = process.env.MEMORY_EMBED_MODEL || cfg.embedModel || DEFAULTS.gatewayModel
  const direct = (process.env.MEMORY_DIRECT_URL || DEFAULTS.direct).replace(/\/+$/, "")
  const directModel = process.env.MEMORY_DIRECT_MODEL || DEFAULTS.directModel
  const directKey =
    process.env.MEMORY_EMBED_KEY || process.env.SILICONFLOW_API_KEY || fk.SILICONFLOW_API_KEY || ""
  return { gateway, gatewayModel, direct, directModel, directKey }
}

function normalizeVectors(json, expect) {
  const data = Array.isArray(json?.data) ? json.data.slice() : []
  data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  const vecs = data.map((d) => {
    const e = d.embedding
    if (Array.isArray(e)) return Float32Array.from(e)
    if (typeof e === "string") {
      const buf = Buffer.from(e, "base64")
      return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
    }
    throw new Error("嵌入返回格式不认识")
  })
  if (expect != null && vecs.length !== expect) {
    throw new Error(`嵌入数量不符：期望 ${expect}，得到 ${vecs.length}`)
  }
  return vecs
}

async function callEndpoint(base, model, key, texts, signal) {
  const headers = { "Content-Type": "application/json" }
  if (key) headers.Authorization = `Bearer ${key}`
  const clean = texts.map(sanitizeText)
  const res = await fetch(`${base}/embeddings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model, input: clean, encoding_format: "float" }),
    signal,
  })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    const err = new Error(`HTTP ${res.status} ${body.slice(0, 200)}`)
    err.status = res.status
    throw err
  }
  return normalizeVectors(await res.json(), clean.length)
}

// 每批最多几条 / 多少字符，以及单次 HTTP 请求的上限。
// 大块（比如 4096 字符）下 16 条一批会把请求推到几十万字符，上游容易
// 卡到 3 分钟再回 504；按字符数切小，卡住的代价也小。
const MAX_TEXTS = 8
const MAX_CHARS = 12_000
const REQUEST_MS = 30_000
const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms))

// 调用方的取消信号 + 单次请求超时，合成一个信号。
function requestSignal(signal, ms) {
  const ctl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctl.abort()
  }, ms)
  const onAbort = () => ctl.abort(signal.reason)
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason)
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  return {
    signal: ctl.signal,
    timedOut: () => timedOut,
    done() {
      clearTimeout(timer)
      if (signal) signal.removeEventListener("abort", onAbort)
    },
  }
}

// 单批向量化：网关优先、官方兜底；429/5xx 退避重试一次。
// 超时不原地重试（同样的请求大概率还是超时），交给上层拆小批。
async function embedOneBatch(texts, cfg, signal) {
  const tries = [
    () => ({ base: cfg.gateway, model: cfg.gatewayModel, key: "" }),
    cfg.directKey ? () => ({ base: cfg.direct, model: cfg.directModel, key: cfg.directKey }) : null,
  ].filter(Boolean)
  let lastErr = null
  let fatal = false
  for (const pick of tries) {
    const { base, model, key } = pick()
    for (let attempt = 0; attempt < 2; attempt++) {
      const req = requestSignal(signal, REQUEST_MS)
      try {
        return await callEndpoint(base, model, key, texts, req.signal)
      } catch (e) {
        lastErr = e
        if (req.timedOut()) {
          lastErr = new Error(`请求超时（${Math.round(REQUEST_MS / 1000)}s）`)
          lastErr.timeout = true
          break
        }
        if (e.status === 401 || e.status === 403 || e.status === 404) fatal = true
        const retryable = e.status === 429 || (e.status >= 500 && e.status < 600)
        if (!retryable) break
        await SLEEP(700 * (attempt + 1))
      } finally {
        req.done()
      }
    }
  }
  const err = new Error(`向量化失败：${lastErr?.message || lastErr}`)
  err.fatal = fatal
  err.timeout = !!lastErr?.timeout
  throw err
}

// 一批失败就拆成两半再试：一条坏掉不至于带走整批。
// 超时不拆——多半是上游整体不可用，拆开只会把 30 秒的等待乘以条数。
async function embedGroup(texts, cfg, signal) {
  try {
    return await embedOneBatch(texts, cfg, signal)
  } catch (e) {
    if (e.fatal || e.timeout || texts.length <= 1) throw e
    const mid = Math.ceil(texts.length / 2)
    const a = await embedGroup(texts.slice(0, mid), cfg, signal)
    const b = await embedGroup(texts.slice(mid), cfg, signal)
    return [...a, ...b]
  }
}

// 按条数和字符数分组，保持原顺序。
export function groupTexts(texts, { maxTexts = MAX_TEXTS, maxChars = MAX_CHARS } = {}) {
  const out = []
  let cur = []
  let chars = 0
  for (const t of texts) {
    const n = String(t).length
    if (cur.length && (cur.length >= maxTexts || chars + n > maxChars)) {
      out.push(cur)
      cur = []
      chars = 0
    }
    cur.push(t)
    chars += n
  }
  if (cur.length) out.push(cur)
  return out
}

// 对外：把一批文本向量化（按 MAX_TEXTS / MAX_CHARS 分批，超时/失败会拆小）。
export async function embedTexts(texts, opts = {}) {
  const cfg = opts.config || embedConfig()
  const signal = opts.signal
  const out = []
  for (const group of groupTexts(texts)) {
    const vecs = await embedGroup(group, cfg, signal)
    for (const v of vecs) out.push(v)
  }
  return out
}
