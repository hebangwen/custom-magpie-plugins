// Xiaohongshu (小红书) as a magpie plugin: the tools of a local
// xiaohongshu-mcp server (Streamable HTTP at /mcp) offered to every agent
// through magpie's plugin-tools MCP server, each named xiaohongshu_<tool>.
//
// The service drives a real browser under the account's cookies, so a call
// takes seconds and its answer is the answer (the feeds, the note, "发布
// 成功"). delete_cookies signs the account out — it is the one tool that
// throws the session away.
//
// The service is a separate process: only it holds the browser and the
// account's cookies, and nothing supervises it. So when a call finds nothing
// listening on its port, this plugin starts it and waits for /health before
// putting the call through again — one start per burst of calls, not one per
// caller, and no terminal to open first. XIAOHONGSHU_AUTOSTART=0 turns that
// off for a setup where something else owns the process.
//
// Set XIAOHONGSHU_MCP_URL when the server isn't on its default port or host,
// XIAOHONGSHU_MCP_BIN when the binary isn't at ~/Code/xiaohongshu-mcp,
// and XIAOHONGSHU_AUTH_TOKEN when it was started with -token/AUTH_TOKEN.

import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"

const DEFAULT_URL = "http://127.0.0.1:18060/mcp"

// magpie ends a tool call at 55 s; this gives up a little before it, so the
// agent is told the browser didn't finish rather than seeing a broken stream.
const CALL_TIMEOUT_MS = 50_000
const PROTOCOL = "2024-11-05"

// Starting the service means a browser boot: seconds, cached, well inside the
// call timeout — but only if the start is shared instead of repeated.
const DEFAULT_BIN = join(homedir(), "Code", "xiaohongshu-mcp", "xiaohongshu-mcp-bin")
const START_WAIT_MS = 30_000
const SPAWN_COOLDOWN_MS = 15_000
const serviceLog = () => join(homedir(), ".config", "magpie", "xiaohongshu-mcp.log")
// An inline image larger than this is written to a file and named instead:
// a base64 note image would eat a context for nothing.
const INLINE_IMAGE_BYTES = 4096

// The tools the service listed when this plugin was written (tools.json,
// kept beside it, refreshed by `node tools.json`-style re-dumps): magpie
// notes a plugin's tools at load time, so they cannot be asked for on the
// fly.
const TOOLS = JSON.parse(readFileSync(new URL("./tools.json", import.meta.url), "utf8"))

const endpoint = () => (process.env.XIAOHONGSHU_MCP_URL || "").trim() || DEFAULT_URL

// ---- the MCP client ----------------------------------------------------------

let sessionId = ""
let nextId = 1

class ServerSaid extends Error {
  constructor(message, { status = 0, code = "" } = {}) {
    super(message)
    this.name = "ServerSaid"
    this.status = status
    this.code = code
  }
}

// sessionLost is what a refused Mcp-Session-Id means: a restarted service
// forgot it, and one more initialize puts the call through.
class SessionLost extends Error {}

// ---- starting the service when nothing is listening --------------------------

const serviceBin = () => (process.env.XIAOHONGSHU_MCP_BIN || "").trim() || DEFAULT_BIN

const autostart = () => (process.env.XIAOHONGSHU_AUTOSTART || "1").trim() !== "0"

// The port the service was asked to listen on comes from the endpoint, so a
// moved endpoint moves the start with it.
function servicePort() {
  try {
    return new URL(endpoint()).port || "18060"
  } catch {
    return "18060"
  }
}

function healthUrl() {
  try {
    const u = new URL(endpoint())
    u.pathname = "/health"
    u.search = ""
    return u.toString()
  } catch {
    return "http://127.0.0.1:18060/health"
  }
}

// refused is the one fetch failure worth starting a server for: nothing was
// listening. A timeout means the browser was busy, and a 5xx means it is up
// and unhappy — starting another one would not help either.
function refused(err) {
  const seen = new Set()
  const walk = (e) => {
    if (!e || typeof e !== "object" || seen.has(e)) return false
    seen.add(e)
    if (e.code === "ECONNREFUSED" || /ECONNREFUSED/.test(String(e.message || ""))) return true
    for (const next of [...(Array.isArray(e.errors) ? e.errors : []), e.cause]) if (walk(next)) return true
    return false
  }
  return walk(err)
}

async function healthy(timeout = 1500) {
  try {
    const res = await fetch(healthUrl(), { signal: AbortSignal.timeout(timeout) })
    return res.ok
  } catch {
    return false
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        reject(signal.reason ?? new Error("aborted"))
      },
      { once: true },
    )
  })
}

// spawnService starts it detached: the service outlives the call that needed
// it, and outlives magpie's plugin host, so the next call finds it already up.
// Its stdout is a log file — a pipe nobody reads would fill and block it. A log
// this plugin cannot open is not a reason to refuse to start the service.
function spawnService(bin) {
  const log = serviceLog()
  let fd = -1
  try {
    mkdirSync(dirname(log), { recursive: true })
    fd = openSync(log, "a")
  } catch {
    fd = -1
  }
  let why = ""
  try {
    const child = spawn(bin, ["-headless", "-port", `:${servicePort()}`], {
      // In its own directory, so it finds the cookies.json saved there; the
      // path is named explicitly too, for a binary kept elsewhere.
      cwd: dirname(bin),
      env: { ...process.env, COOKIES_PATH: join(dirname(bin), "cookies.json") },
      detached: true,
      stdio: ["ignore", fd >= 0 ? fd : "ignore", fd >= 0 ? fd : "ignore"],
    })
    child.once("error", (e) => {
      why = e?.message || String(e)
    })
    child.once("exit", (code, signalName) => {
      why = why || `进程退出（${code ?? signalName}）`
    })
    child.unref()
    return { reason: () => why }
  } finally {
    if (fd >= 0) closeSync(fd)
  }
}

let starting = null
let startedAt = 0

// startService is shared: ten calls finding the port closed start one service,
// not ten. It resolves once /health answers, and rejects saying what happened
// to the process it started.
function startService(signal) {
  if (!starting) {
    starting = (async () => {
      if (await healthy()) return
      const bin = serviceBin()
      if (Date.now() - startedAt < SPAWN_COOLDOWN_MS) {
        throw new ServerSaid(
          `连不上小红书服务 ${endpoint()}，刚试过启动 ${bin} 它还没应答，日志 ${serviceLog()}`,
        )
      }
      startedAt = Date.now()
      const proc = spawnService(bin)
      // died is a start that will never come up: say why now, and let the next
      // call try again instead of serving it the cooldown message.
      const died = () => {
        const why = proc.reason()
        if (why) startedAt = 0
        return why
      }
      const until = Date.now() + START_WAIT_MS
      while (Date.now() < until) {
        if (signal?.aborted) throw signal.reason ?? new Error("aborted")
        const why = died()
        if (why) throw new ServerSaid(`拉起小红书服务失败（${why}）：${bin}\n日志 ${serviceLog()}`)
        if (await healthy()) return
        await sleep(300, signal)
      }
      throw new ServerSaid(
        `小红书服务 ${Math.round(START_WAIT_MS / 1000)} 秒内没应答（${proc.reason() || "仍在启动"}）：` +
          `${bin}\n日志 ${serviceLog()}`,
      )
    })().finally(() => {
      starting = null
    })
  }
  return starting
}

function headers() {
  const h = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }
  if (sessionId) h["Mcp-Session-Id"] = sessionId
  const token = (process.env.XIAOHONGSHU_AUTH_TOKEN || "").trim()
  if (token) h.Authorization = `Bearer ${token}`
  return h
}

// ssePayload is a text/event-stream body's answers, in order: the service
// answers JSON by default, and SSE when a client asks for a stream.
function ssePayload(text) {
  const out = []
  for (const block of text.replace(/\r\n/g, "\n").split("\n\n")) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n")
    if (!data.trim() || data.trim() === "[DONE]") continue
    try {
      out.push(JSON.parse(data))
    } catch {}
  }
  return out
}

async function post(payload, signal, retry = true) {
  let res
  try {
    res = await fetch(endpoint(), { method: "POST", headers: headers(), body: JSON.stringify(payload), signal })
  } catch (e) {
    if (e?.name === "AbortError" || e?.name === "TimeoutError") throw e
    // Nothing listening: start it and put the same call through once more.
    // Only a refused connection retries — the request never reached anything,
    // so a write tool cannot be run twice by this.
    if (retry && autostart() && refused(e)) {
      await startService(signal)
      return post(payload, signal, false)
    }
    throw new ServerSaid(
      `连不上小红书服务 ${endpoint()}（${e?.message || e}）。它是本机的 xiaohongshu-mcp，` +
        `先启动：~/Code/xiaohongshu-mcp/xiaohongshu-mcp-bin -headless -port :18060`,
    )
  }
  const sid = res.headers.get("mcp-session-id")
  if (sid) sessionId = sid
  const text = await res.text()
  if (!res.ok) {
    const why = text.slice(0, 400) || `${res.status} ${res.statusText}`
    if (res.status === 401) {
      throw new ServerSaid(
        `小红书服务要求鉴权（401）：给它 -token，或设置 XIAOHONGSHU_AUTH_TOKEN 与之一致。${why}`,
        { status: res.status },
      )
    }
    if (res.status === 400 || res.status === 404) {
      if (/session/i.test(why)) {
        sessionId = ""
        throw new SessionLost(why)
      }
    }
    throw new ServerSaid(why, { status: res.status })
  }
  const ct = (res.headers.get("content-type") || "").toLowerCase()
  const messages = ct.includes("text/event-stream") ? ssePayload(text) : [JSON.parse(text || "{}")]
  const answer = messages.find((m) => m && m.id === payload.id) ?? messages[messages.length - 1]
  if (!answer) throw new ServerSaid(`小红书服务没有回答 ${payload.method}：${text.slice(0, 200)}`)
  if (answer.error) throw new ServerSaid(String(answer.error.message || answer.error), { code: String(answer.error.code ?? "") })
  return answer.result
}

async function rpc(method, params, signal) {
  return post({ jsonrpc: "2.0", id: nextId++, method, params }, signal)
}

async function openSession(signal) {
  sessionId = ""
  await post(
    {
      jsonrpc: "2.0",
      id: nextId++,
      method: "initialize",
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "magpie", version: "plugin" } },
    },
    signal,
  )
  if (sessionId) {
    // the handshake's second half; a stateless service takes it or not
    try {
      await post({ jsonrpc: "2.0", method: "notifications/initialized" }, signal)
    } catch {}
  }
}

async function callTool(name, args, signal) {
  const params = { name, arguments: args && typeof args === "object" && !Array.isArray(args) ? args : {} }
  try {
    return await rpc("tools/call", params, signal)
  } catch (e) {
    if (!(e instanceof SessionLost)) throw e
    await openSession(signal)
    return rpc("tools/call", params, signal)
  }
}

// ---- answers -----------------------------------------------------------------

// imageFile writes an inline image out rather than into the agent's context.
function imageFile(data, mimeType) {
  const bytes = Buffer.from(data, "base64")
  if (bytes.length <= INLINE_IMAGE_BYTES) return ""
  const ext = /png/.test(mimeType) ? ".png" : /jpe?g/.test(mimeType) ? ".jpg" : /webp/.test(mimeType) ? ".webp" : ".bin"
  const file = join(tmpdir(), `xiaohongshu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`)
  mkdirSync(tmpdir(), { recursive: true })
  writeFileSync(file, bytes)
  return file
}

// said is the tool's answer as text: every content block in order, an image
// only as the file it was written to.
function said(result) {
  const parts = []
  for (const c of result?.content ?? []) {
    if (c?.type === "text" && typeof c.text === "string") parts.push(c.text)
    else if (c?.type === "image" && typeof c.data === "string") {
      const file = imageFile(c.data, c.mimeType || "")
      const kb = Math.round(Buffer.from(c.data, "base64").length / 1024)
      parts.push(file ? `[图片 ${kb} KB，已写入 ${file}]` : `[图片 ${kb} KB，内联 base64：${c.data}]`)
    } else if (c?.type === "resource" && c.resource) {
      parts.push(typeof c.resource.text === "string" ? c.resource.text : JSON.stringify(c.resource))
    } else if (c) parts.push(JSON.stringify(c))
  }
  if (result?.structuredContent) parts.push(JSON.stringify(result.structuredContent))
  return parts.join("\n\n")
}

function callSignal(ctx) {
  const signals = [AbortSignal.timeout(CALL_TIMEOUT_MS)]
  if (ctx?.abort) signals.push(ctx.abort)
  // AbortSignal.any keeps the first to fire; the fallback covers a runtime
  // without it.
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals)
  const ctl = new AbortController()
  for (const s of signals) {
    if (s.aborted) {
      ctl.abort(s.reason)
      break
    }
    s.addEventListener("abort", () => ctl.abort(s.reason), { once: true })
  }
  return ctl.signal
}

// ---- the plugin --------------------------------------------------------------

const tool = {}
for (const t of TOOLS) {
  tool[t.name] = {
    description: t.description,
    args: t.inputSchema,
    async execute(args, ctx) {
      const result = await callTool(t.name, args, callSignal(ctx))
      const text = said(result)
      if (result?.isError) throw new Error(text || `${t.name} 失败`)
      return text
    },
  }
}

export const XiaohongshuPlugin = async () => ({
  tool,
})

export const _internal = {
  endpoint,
  ssePayload,
  said,
  imageFile,
  callTool,
  openSession,
  refused,
  healthy,
  serviceBin,
  servicePort,
  startService,
  TOOLS,
}
