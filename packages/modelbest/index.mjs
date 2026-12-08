// ModelBest (面壁智能) as an OpenCode / magpie provider plugin.
//
// ModelBest's open platform serves OpenAI-compatible chat completions at
// https://api.modelbest.cn/v1, and VoxCPM speech synthesis at
// /v1/audio/speech (SSE, Base64 WAV chunks).
//
// Beyond the models themselves the plugin:
//
//   • shows the account's credit balance (Usage page, tray and provider
//     card) by reading https://platform.modelbest.cn/api/billing/account;
//   • presses ModelBest's daily check-in (签到) through
//     POST /api/rewards/daily-checkins for magpie's daily check-in loop;
//   • gives every agent a `speech` tool through magpie's plugin-tools MCP
//     server, which synthesizes text with VoxCPM and writes a WAV file.
//
// The chat API is authenticated by an API key. Balance and check-in are
// console actions, so they need the console's own login token (`map_token`
// in localStorage); it is kept beside the API key in the account's
// metadata. Without it the models still work and the balance card says how
// to add it.
//
// That token expires (it is a JWT). When it does — or when the console
// refuses it — the usage read answers `signIn: "expired"`, which is how
// magpie marks the account as needing a sign-in again: the account's row in
// Providers then offers "Sign in again", and the words beside it name the
// console's login page and its API key page, so a new token is a copy, a
// paste and no removed account. A read that merely failed (a network, a 5xx)
// leaves the sign-in as it was.

import { Buffer } from "node:buffer"
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, extname, isAbsolute, join, resolve } from "node:path"

const PROVIDER_ID = "modelbest"
const PROVIDER_NAME = "ModelBest 面壁智能"
const NPM = "@ai-sdk/openai-compatible"
const DEFAULT_SPEECH_MODEL = "VoxCPM2"
const MAX_REF_AUDIO = 5 * 1024 * 1024
const SPEECH_TIMEOUT_MS = 50_000
const MODEL_TTL_MS = 5 * 60_000

const SITES = {
  legacy: { api: "https://api.modelbest.cn", console: "https://platform.modelbest.cn" },
  gcp: { api: "https://api.modelbest.ai", console: "https://platform.modelbest.ai" },
}

const trim = (v) => (typeof v === "string" ? v.trim() : "")

// consoleWeb is the console's root: what MODELBEST_CONSOLE_BASE points at
// with any /api or /console taken off, else the site's own.
function consoleWeb() {
  return (trim(process.env.MODELBEST_CONSOLE_BASE) || SITES[site()].console)
    .replace(/\/+$/, "")
    .replace(/\/api$/, "")
    .replace(/\/console$/, "")
}

// consoleLoginUrl is where a person signs in again: the console's login page,
// said on every message that asks for a new map_token, so the address is
// there to click or copy when the old token has expired.
function consoleLoginUrl() {
  return `${consoleWeb()}/console`
}

// consoleKeysUrl is the console's API key page, for an account whose key was
// deleted or replaced rather than its token expired.
function consoleKeysUrl() {
  return `${consoleWeb()}/console/keys`
}

// signInAgain is the line every lapse carries: where to sign in, and how to
// put the new map_token back into magpie without removing the account — the
// account row's "Sign in again" (Providers → ModelBest) asks for it again.
function signInAgain() {
  return (
    `重新登录：${consoleLoginUrl()} → 浏览器控制台执行 localStorage.getItem('map_token')，` +
    `再到 Providers → ModelBest 账号行点「Sign in again」粘贴新令牌即可（无需先删除账号）。API Key 页：${consoleKeysUrl()}`
  )
}

function consoleHelp() {
  return `未绑定控制台令牌（map_token）。${signInAgain()}`
}

function site() {
  const s = trim(process.env.MODELBEST_SITE).toLowerCase()
  return s === "gcp" || s === "global" || s === "intl" ? "gcp" : "legacy"
}

function apiBase() {
  let base = (trim(process.env.MODELBEST_API_BASE) || SITES[site()].api).replace(/[?#].*$/, "").replace(/\/+$/, "")
  // MODELBEST_API_BASE is a root URL, but a pasted endpoint is easy to
  // mistake for one: .../v1/chat/completions, .../v1/models and the rest
  // are taken back to the root rather than joined into .../chat/completions/v1.
  base = base.replace(/\/(?:v1\/)?(?:chat\/completions|responses|models|audio\/speech)$/i, "")
  return base.replace(/\/v1$/i, "")
}

const v1 = () => `${apiBase()}/v1`

function consoleBase() {
  let base = trim(process.env.MODELBEST_CONSOLE_BASE) || `${SITES[site()].console}/api`
  base = base.replace(/\/+$/, "").replace(/\/console$/, "")
  return /\/api$/.test(base) ? base : `${base}/api`
}

class VendorError extends Error {
  constructor(message, { status = 0, code = "", kind = "vendor" } = {}) {
    super(message)
    this.name = "VendorError"
    this.status = status
    this.code = code
    this.kind = kind
    this.expired = false
  }
}

function num(v) {
  const n = typeof v === "string" ? Number(v) : v
  return typeof n === "number" && Number.isFinite(n) ? n : undefined
}

function firstNum(...values) {
  for (const v of values) {
    const n = num(v)
    if (n !== undefined) return n
  }
  return undefined
}

function formatCredits(v) {
  const n = num(v)
  if (n === undefined) return String(v ?? "")
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 }).format(n)
}

// ---- the console's login token ----------------------------------------------

// normalizeConsoleToken accepts what a user is likely to paste: the bare
// JWT, "Bearer <jwt>", a quoted string, a JSON object holding it, or a
// snippet of localStorage.
function normalizeConsoleToken(raw) {
  let s = trim(raw)
  if (!s) return ""
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim()
  s = s.replace(/^Bearer\s+/i, "").trim()
  if (s.startsWith("{")) {
    try {
      const obj = JSON.parse(s)
      for (const k of ["map_token", "token", "access_token", "accessToken"]) {
        if (typeof obj?.[k] === "string" && obj[k].trim()) return normalizeConsoleToken(obj[k])
      }
      if (typeof obj?.data?.token === "string") return normalizeConsoleToken(obj.data.token)
      if (typeof obj?.data?.access_token === "string") return normalizeConsoleToken(obj.data.access_token)
    } catch {}
  }
  const m = /(?:^|[?&;,\s])map_token(?:=|["']?\s*:\s*["']?)([^&;,"'\s]+)/i.exec(s)
  if (m) return m[1].trim()
  return s.split(/\s+/)[0]
}

function jwtClaims(token) {
  const parts = trim(token).split(".")
  if (parts.length < 2 || !parts[1]) return null
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
  } catch {
    return null
  }
}

function jwtExpiry(token) {
  const claims = jwtClaims(token)
  const exp = Number(claims?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

function tokenProblem(token) {
  if (!token) return consoleHelp()
  const exp = jwtExpiry(token)
  if (exp > 0 && Date.now() >= exp) {
    return `控制台令牌（map_token）已过期。${signInAgain()}`
  }
  return ""
}

function consoleTokenOf(auth) {
  const md = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  return normalizeConsoleToken(
    md.consoleToken ?? md.mapToken ?? md.console_token ?? md.map_token ?? auth?.consoleToken ?? auth?.mapToken ?? "",
  )
}

function apiKeyOf(auth) {
  if (!auth) return ""
  if (auth.type === "api") return trim(auth.key)
  // only API keys sign in here; an OAuth entry is not one of ours
  return trim(auth.access)
}

// ---- talking to ModelBest ----------------------------------------------------

async function apiJson(path, key, init = {}) {
  const headers = new Headers(init.headers)
  headers.set("Authorization", `Bearer ${key}`)
  if (!headers.has("Accept")) headers.set("Accept", "application/json")
  if (init.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json")
  const signal = init.signal ?? AbortSignal.timeout(20_000)
  const res = await fetch(`${v1()}${path}`, { ...init, headers, signal })
  const text = await res.text()
  if (!res.ok) {
    let payload
    try {
      payload = JSON.parse(text)
    } catch {}
    const message =
      payload?.error?.message || payload?.message || payload?.error?.code || text.slice(0, 300) || `${res.status} ${res.statusText}`
    throw new VendorError(String(message), { status: res.status, code: String(payload?.error?.code ?? ""), kind: "api" })
  }
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function consoleApi(method, path, { token, body } = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "Accept-Language": "zh-CN",
    "Content-Type": "application/json",
  }
  const res = await fetch(`${consoleBase()}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let env
  try {
    env = JSON.parse(text)
  } catch {}
  if (env && typeof env === "object" && "code" in env) {
    const code = Number(env.code)
    if (code !== 0) {
      const err = new VendorError(String(env.message || `控制台返回错误码 ${env.code}`), {
        status: res.status,
        code: String(env.code),
        kind: "console",
      })
      if (res.status === 401 || code === 10001 || code === 10003) err.expired = true
      throw err
    }
    return env.data
  }
  if (!res.ok) {
    const err = new VendorError(String(env?.message || text.slice(0, 300) || `${res.status} ${res.statusText}`), {
      status: res.status,
      kind: "console",
    })
    if (res.status === 401) err.expired = true
    throw err
  }
  return env
}

// ---- models ------------------------------------------------------------------

// modelOf reads one model from GET /v1/models, whichever of the shapes a
// vendor uses: an OpenAI list, a bare array, or a name-and-capabilities
// object.
function modelOf(m) {
  const id = trim(m?.id ?? m?.model ?? m?.name)
  if (!id) return null
  const caps = m?.capabilities ?? m?.capability ?? m?.tags ?? m?.features
  let capText = ""
  try {
    capText = typeof caps === "string" ? caps : JSON.stringify(caps ?? "")
  } catch {}
  const capObj = caps && typeof caps === "object" && !Array.isArray(caps) ? caps : null
  const speech =
    /voxcpm|(^|[-_/])speech([-_/]|$)|speech[_-]?synthesis|text[_-]?to[_-]?speech/i.test(id) ||
    /speech_synthesis|text-to-speech|"tts"/i.test(capText) ||
    capObj?.speech_synthesis === true
  const realtime =
    /realtime|full[_-]?duplex/i.test(id) ||
    /realtime_dialog|full[_-]?duplex/i.test(capText) ||
    capObj?.realtime_dialog === true
  const image =
    /(^|[-_/])(v|vl|vision)([-_/]|\d)|minicpm[-_]?v|minicpm[-_]?o|vision|multimodal/i.test(id) ||
    /input_image|"image"\s*:\s*true/i.test(capText) ||
    capObj?.input_image === true ||
    capObj?.input?.image === true
  const audio =
    /input_audio|"audio"\s*:\s*true|omni/i.test(capText) ||
    /minicpm[-_]?o/i.test(id) ||
    capObj?.input_audio === true ||
    capObj?.input?.audio === true
  const context = firstNum(
    m?.context_window,
    m?.context_length,
    m?.max_context_length,
    m?.max_input_tokens,
    m?.limit?.context,
  )
  const output = firstNum(m?.max_output_tokens, m?.max_tokens, m?.limit?.output)
  return {
    id,
    name: trim(m?.display_name) || trim(m?.name) || id,
    context: context ?? 0,
    output: output ?? 0,
    speech,
    realtime,
    image,
    audio,
  }
}

function isChatModel(m) {
  if (m.speech || m.realtime) return false
  return !/embed|rerank|whisper|transcri|moderation|(^|[-_/])tts($|[-_/])|audio[_-]?speech/i.test(m.id)
}

const modelCache = new Map()

async function liveModels(key) {
  const hit = modelCache.get(key)
  if (hit && Date.now() - hit.at < MODEL_TTL_MS) return hit.list
  const data = await apiJson("/models", key)
  const root = data?.data ?? data
  const arr = Array.isArray(root)
    ? root
    : Array.isArray(root?.models)
      ? root.models
      : Array.isArray(root?.data)
        ? root.data
        : []
  const list = arr.map(modelOf).filter(Boolean)
  modelCache.set(key, { at: Date.now(), list })
  return list
}

function providerModel(m) {
  const input = ["text"]
  if (m.image) input.push("image")
  if (m.audio) input.push("audio")
  const out = {
    id: m.id,
    name: m.name,
    limit: { context: m.context, output: m.output },
    tool_call: true,
    modalities: { input, output: ["text"] },
  }
  if (m.image) out.attachment = true
  return out
}

// speechModel is a text-to-speech model as magpie reads one: text in,
// audio out. magpie keeps it out of the chat lists (pluginTalks) and its
// /v1/audio/speech route forwards a request for "modelbest/<id>" to this
// plugin's fetch, which turns ModelBest's SSE into the audio OpenAI's API
// answers with (speechProxy). Only listed when running under magpie:
// OpenCode has no such speech API and would offer it as a chat model.
function speechModel(m) {
  return {
    id: speechAlias(m.id),
    name: m.name,
    limit: { context: 0, output: 0 },
    tool_call: false,
    modalities: { input: ["text"], output: ["audio"] },
  }
}

// speechAlias is a speech model's id as magpie reads one: magpie finds the
// text-to-speech model of a provider by its id (catalog.ServesOf: "tts-",
// "-tts"), and ModelBest's VoxCPM2 says nothing of the sort. The alias
// keeps the vendor's name on screen while the id says what the model is;
// vendorSpeechModel takes the suffix back off before ModelBest is asked.
function speechAlias(id) {
  const s = trim(id)
  return /-tts$/i.test(s) ? s : s + "-tts"
}

// underMagpie is whether this plugin runs in magpie's plugin host (which
// sets MAGPIE_ADDR) rather than OpenCode's.
function underMagpie() {
  return Boolean(trim(process.env.MAGPIE_ADDR) || trim(process.env.MAGPIE_CONFIG_DIR))
}

// vendorSpeechModel is the speech model id ModelBest should be asked for:
// the provider-qualified id magpie hands the plugin ("modelbest/VoxCPM2")
// is taken back to the vendor's own ("VoxCPM2").
function vendorSpeechModel(id) {
  let s = trim(id)
  for (const prefix of [`${PROVIDER_ID}/`, `${PROVIDER_ID}-plugin/`]) {
    if (s.startsWith(prefix)) s = s.slice(prefix.length)
  }
  if (s.endsWith("-tts")) s = s.slice(0, -4)
  return s || DEFAULT_SPEECH_MODEL
}

// vendorVoice is the voice ModelBest should be asked for. Its speech API
// accepts one voice today ("Invalid voice 'alloy'. Supported: default"),
// while OpenAI's clients — and magpie's own Quick check — send alloy,
// echo, shimmer…, so any other name is taken to the only one it has. A
// reference clip (ref_audio) still does the cloning; voice is no part of it.
function vendorVoice(value) {
  const s = trim(value)
  return /^default$/i.test(s) ? s : "default"
}

// ---- usage (balance) ---------------------------------------------------------

function consoleErrorText(e) {
  if (e?.expired) {
    return `控制台令牌（map_token）已失效或被拒绝。${signInAgain()}`
  }
  return e?.message || String(e)
}

async function readBalance(getAuth) {
  const auth = await getAuth()
  const key = apiKeyOf(auth)
  if (!key) return { error: `未登录 ModelBest。${signInAgain()}`, signIn: "expired" }
  if (auth?.metadata?.consoleOff === true) return { plan: "ModelBest（仅模型）", signIn: "kept" }
  const token = consoleTokenOf(auth)
  const problem = tokenProblem(token)
  // a missing or expired console token is exactly what "Sign in again" is
  // for: the account is marked lapsed so magpie offers that button on the
  // account's row, rather than only a card that says the balance failed.
  // A console that merely couldn't be reached leaves the mark alone.
  if (problem) return { error: problem, signIn: "expired" }
  try {
    const account = await consoleApi("GET", "/billing/account", { token })
    if (!account || typeof account !== "object") return { error: "控制台没有返回余额数据", signIn: "kept" }
    const parts = []
    const raw = account?.balance
    const balance = raw && typeof raw === "object" ? raw.amount ?? raw.value ?? raw.credits ?? raw.balance : raw
    if (balance !== undefined && balance !== null && balance !== "") parts.push(`${formatCredits(balance)} 积分`)
    if (String(account?.financial_status ?? "").toUpperCase() === "ARREARS") parts.push("欠费")
    else {
      const billing = account?.billing_enabled
      if (billing === false || billing === "false" || billing === 0 || billing === "0") parts.push("未开通计费")
    }
    const claims = jwtClaims(token)
    return {
      plan: "ModelBest 积分",
      balance: parts.join(" · ") || "0 积分",
      user: trim(claims?.email) || trim(claims?.name) || trim(auth?.accountId),
      signIn: "kept",
    }
  } catch (e) {
    // a refused token is a lapse to sign in again; anything else (a 5xx, a
    // timeout, a proxy in the way) says nothing about the sign-in
    return { error: consoleErrorText(e), signIn: e?.expired ? "expired" : "kept" }
  }
}

// ---- daily check-in ----------------------------------------------------------

async function dailyCheckin(getAuth) {
  const auth = await getAuth()
  const key = apiKeyOf(auth)
  if (!key) return { outcome: "failed", message: "未登录 ModelBest" }
  if (auth?.metadata?.consoleOff === true) {
    return { outcome: "ineligible", message: "此账号以「仅模型」方式添加，未绑定控制台令牌，跳过签到" }
  }
  const token = consoleTokenOf(auth)
  if (!token) return { outcome: "ineligible", message: consoleHelp() }
  const problem = tokenProblem(token)
  if (problem) return { outcome: "failed", message: problem }
  try {
    const rewards = await consoleApi("GET", "/rewards", { token })
    const points =
      firstNum(rewards?.daily_checkin_points?.amount, rewards?.daily_checkin_points?.value, rewards?.daily_checkin_points) ?? 0
    const enabled = rewards?.daily_checkin_enabled
    if (enabled === false || enabled === "false" || enabled === 0 || enabled === "0") {
      return { outcome: "ineligible", credit: points, message: "该账号当前没有开启每日签到" }
    }
    if (rewards?.claimed_today) {
      return { outcome: "done", credit: points, message: "今日已签到" }
    }
    const got = await consoleApi("POST", "/rewards/daily-checkins", { token })
    const credit =
      firstNum(
        got?.points,
        got?.credit,
        got?.reward_points,
        got?.daily_checkin_points,
        got?.amount,
        got?.daily_checkin?.points,
        got?.reward?.points,
        got?.reward?.amount,
        points,
      ) ?? 0
    return {
      outcome: "claimed",
      credit,
      message: credit > 0 ? `签到成功，+${credit} 积分` : "签到成功",
    }
  } catch (e) {
    const why = e?.message || ""
    if (/已(经)?签|已领取|已领|领取过|already\s*(checked|claimed)|重复/i.test(why)) {
      return { outcome: "done", message: why }
    }
    if (/captcha|验证码|滑块|人机验证/i.test(why)) return { outcome: "captcha", message: why }
    if (/未开始|未开启活动|not\s*(active|started)|inactive/i.test(why)) return { outcome: "inactive", message: why }
    return { outcome: "failed", message: consoleErrorText(e) }
  }
}

// ---- VoxCPM speech -----------------------------------------------------------

function authStoreCandidates(ctx) {
  const dirs = []
  const add = (d) => {
    const s = trim(d)
    if (s) dirs.push(s)
  }
  add(ctx?.directory)
  add(process.env.MAGPIE_CONFIG_DIR)
  const xdg = trim(process.env.XDG_CONFIG_HOME)
  if (xdg && isAbsolute(xdg)) add(join(xdg, "magpie"))
  add(join(homedir(), ".config", "magpie"))
  return [...new Set(dirs)].map((d) => join(d, "plugin-auth.json"))
}

// apiKeyFromStore reads the first signed-in ModelBest account's API key
// from magpie's plugin-auth.json. Tools run outside an account's scope, so
// the store is the one place the tool can find the key it should use.
function apiKeyFromStore(ctx) {
  for (const file of authStoreCandidates(ctx)) {
    let all
    try {
      all = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      continue
    }
    if (!all || typeof all !== "object") continue
    const keys = Object.keys(all)
      .filter((k) => k === PROVIDER_ID || k.startsWith(`${PROVIDER_ID}#`))
      .sort((a, b) => (a === PROVIDER_ID ? -1 : b === PROVIDER_ID ? 1 : a.localeCompare(b)))
    for (const k of keys) {
      const a = all[k]
      if (a?.type === "api") {
        const key = trim(a.key)
        if (key) return key
      }
    }
  }
  return ""
}

// singleStoredApiKey is the one ModelBest API key magpie has saved, when there
// is exactly one across every auth store candidate. magpie's sign-in form asks
// for the key in its own field, and an api method whose authorize() answers no
// key at all is refused when that field is empty ("…'s sign-in gave no key").
// "Sign in again" opens with the key field blank, so pasting only a fresh
// map_token used to fail even though the account already held a good key;
// reusing the single saved key there keeps the account. Two or more keys are
// ambiguous, so "" is returned and the sign-in falls back to magpie's field.
function singleStoredApiKey() {
  const keys = new Set()
  for (const file of authStoreCandidates()) {
    let all
    try {
      all = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      continue
    }
    if (!all || typeof all !== "object") continue
    for (const k of Object.keys(all)) {
      if (k !== PROVIDER_ID && !k.startsWith(`${PROVIDER_ID}#`)) continue
      const a = all[k]
      if (a?.type === "api" && trim(a.key)) keys.add(trim(a.key))
    }
  }
  return keys.size === 1 ? [...keys][0] : ""
}

function speechKey(ctx) {
  return trim(process.env.MODELBEST_API_KEY) || apiKeyFromStore(ctx)
}

function expandHome(p) {
  if (p === "~") return homedir()
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p
}

function wavDataUri(value) {
  const raw = trim(value)
  if (!raw) return ""
  if (/^https?:\/\//i.test(raw)) {
    throw new Error("ref_audio 只接受本地 WAV 文件或 data:audio/wav;base64,...，不接受 URL")
  }
  let b64 = ""
  if (/^data:/i.test(raw)) {
    const m = /^data:audio\/[a-z0-9.+-]+;base64,(.+)$/is.exec(raw)
    if (!m) throw new Error("ref_audio 的 data URI 必须是 data:audio/wav;base64,...")
    b64 = m[1].replace(/\s+/g, "")
  } else {
    const path = expandHome(raw)
    let st
    try {
      st = statSync(path)
    } catch {
      throw new Error(`找不到参考音频文件：${path}`)
    }
    if (!st.isFile()) throw new Error(`参考音频不是文件：${path}`)
    if (st.size > MAX_REF_AUDIO) {
      throw new Error(`参考音频超过 5 MiB（${st.size} bytes），VoxCPM 只接受 5 MiB 以内的 WAV`)
    }
    const ext = extname(path).toLowerCase()
    if (ext && ext !== ".wav" && ext !== ".wave") {
      throw new Error(`参考音频必须是 WAV 文件（当前是 ${ext}）；API 不接受 mp3 或其他格式`)
    }
    b64 = readFileSync(path).toString("base64")
  }
  const bytes = Buffer.from(b64, "base64")
  if (!bytes.length) throw new Error("参考音频是空的")
  if (bytes.length > MAX_REF_AUDIO) throw new Error("参考音频超过 5 MiB，VoxCPM 只接受 5 MiB 以内的 WAV")
  return `data:audio/wav;base64,${b64}`
}

function outputFile(args, ctx) {
  const wanted = trim(args?.output)
  if (!wanted) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    return join(tmpdir(), `modelbest-speech-${stamp}.wav`)
  }
  const p = expandHome(wanted)
  return isAbsolute(p) ? p : resolve(ctx?.directory || process.cwd(), p)
}

function decodeChunk(value) {
  if (typeof value !== "string" || !value.trim()) return Buffer.alloc(0)
  let b64 = value.trim()
  const comma = b64.indexOf(",")
  if (b64.startsWith("data:") && comma >= 0) b64 = b64.slice(comma + 1)
  return Buffer.from(b64.replace(/\s+/g, ""), "base64")
}

function parseSSEBlock(block) {
  let event = ""
  const data = []
  for (const line of block.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    if (!line || line.startsWith(":")) continue
    const i = line.indexOf(":")
    const field = i < 0 ? line : line.slice(0, i)
    let value = i < 0 ? "" : line.slice(i + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "event") event = value
    else if (field === "data") data.push(value)
  }
  if (!event && data.length === 0) return null
  const raw = data.join("\n")
  let parsed = null
  if (raw && raw !== "[DONE]") {
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = raw
    }
  }
  return { event, data: parsed, raw }
}

async function* sseEvents(body) {
  const decoder = new TextDecoder()
  let buf = ""
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true })
    let match
    while ((match = /\r?\n\r?\n/.exec(buf))) {
      const block = buf.slice(0, match.index)
      buf = buf.slice(match.index + match[0].length)
      const ev = parseSSEBlock(block)
      if (ev) yield ev
    }
  }
  buf += decoder.decode()
  if (buf.trim()) {
    const ev = parseSSEBlock(buf)
    if (ev) yield ev
  }
}

async function speechError(res) {
  const text = await res.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {}
  const message =
    payload?.error?.message ||
    payload?.message ||
    payload?.error?.code ||
    text.slice(0, 300) ||
    `${res.status} ${res.statusText}`
  const err = new VendorError(String(message), { status: res.status, kind: "speech" })
  if (res.status === 401) err.expired = true
  return err
}

async function speechStream(res) {
  if (!res.ok) throw await speechError(res)
  const ct = (res.headers.get("content-type") || "").toLowerCase()
  if (!ct.includes("text/event-stream") && !ct.includes("application/x-ndjson") && !ct.includes("ndjson")) {
    const buf = Buffer.from(await res.arrayBuffer())
    if (ct.includes("application/json")) {
      let payload
      try {
        payload = JSON.parse(buf.toString("utf8"))
      } catch {}
      if (payload?.error) throw new VendorError(String(payload.error.message || payload.error), { kind: "speech" })
    }
    if (!buf.length) throw new Error("VoxCPM 没有返回音频")
    return { audio: buf, usage: null }
  }
  const parts = []
  let usage = null
  for await (const ev of sseEvents(res.body)) {
    const data = ev.data
    if (data && typeof data === "object" && data.error) {
      throw new VendorError(String(data.error.message || data.error), { kind: "speech" })
    }
    const kind = ev.event || trim(data?.type)
    const b64 =
      data && typeof data === "object"
        ? data.audio || (/audio|speech/i.test(kind) ? data.delta || data.data : "")
        : ""
    if (b64) {
      const chunk = decodeChunk(b64)
      if (chunk.length) parts.push(chunk)
    }
    if (/speech\.audio\.done/i.test(kind)) {
      if (data && typeof data === "object") usage = data.usage ?? usage
      break
    }
  }
  const audio = Buffer.concat(parts)
  if (!audio.length) throw new Error("VoxCPM 没有返回音频（SSE 中没有 speech.audio.delta）")
  return { audio, usage }
}

async function synthesize(args, ctx) {
  const text = trim(args?.text)
  if (!text) throw new Error("text 不能为空")
  if (text.length > 20_000) throw new Error("text 太长（最多 20000 字符）；请分段合成")
  const key = speechKey(ctx)
  if (!key) {
    throw new Error("没有可用的 ModelBest API Key：请先在 magpie 中登录 ModelBest，或设置 MODELBEST_API_KEY")
  }
  const requested = trim(args?.model) || trim(process.env.MODELBEST_SPEECH_MODEL)
  let model = requested || DEFAULT_SPEECH_MODEL
  const voice = vendorVoice(args?.voice)
  const ref = wavDataUri(args?.ref_audio)
  const post = (id) => {
    const body = { model: id, input: text, voice, response_format: "wav" }
    if (ref) body.ref_audio = ref
    const cfg = num(args?.cfg_value)
    if (cfg !== undefined) body.cfg_value = cfg
    if (args?.denoise === true) body.denoise = true
    if (args?.do_normalize === true) body.do_normalize = true
    return fetch(`${v1()}/audio/speech`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SPEECH_TIMEOUT_MS),
    })
  }
  let res = await post(model)
  // a default model the account doesn't serve: use the first speech model
  // its own /v1/models lists, without asking the caller to name one
  if (!res.ok && !requested && res.status === 404) {
    const alt = (await liveModels(key).catch(() => [])).find((m) => m.speech)
    if (alt && alt.id !== model) {
      // drain the failing response only when it is really replaced: reading
      // it first and keeping it would leave speechStream with a spent body
      // ("Body already used") instead of the vendor's own 404 message
      await res.text().catch(() => {})
      model = alt.id
      res = await post(model)
    }
  }
  const { audio, usage } = await speechStream(res)
  const file = outputFile(args, ctx)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, audio, { mode: 0o644 })
  const out = { file, bytes: audio.length, format: "wav", model, voice }
  if (usage) out.usage = usage
  return out
}

// speechProxy answers magpie's POST /v1/audio/speech: the body is OpenAI's
// ({model, input, voice, response_format, stream_format…}), and ModelBest's
// /v1/audio/speech answers SSE of Base64 WAV chunks instead of the audio
// OpenAI's clients expect. Unless the caller asked for SSE, the chunks are
// joined here and answered as one WAV, which is what an OpenAI client
// (or magpie's own route) can save and play. A vendor error keeps its
// status and is answered in OpenAI's error shape.
async function speechProxy(url, init = {}) {
  const headers = new Headers(init.headers ?? {})
  let payload
  try {
    const raw = init.body
    const text = typeof raw === "string" ? raw : Buffer.from(raw ?? []).toString("utf8")
    payload = JSON.parse(text)
  } catch {
    return fetch(url, init)
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return fetch(url, init)
  payload.model = vendorSpeechModel(payload.model)
  payload.voice = vendorVoice(payload.voice)
  // ModelBest makes WAV alone ("语音合成仅支持 response_format=wav") and
  // refuses every other format, OpenAI's default mp3 among them: ask for
  // WAV whichever the caller named, and answer it as audio/wav.
  payload.response_format = "wav"
  const wantsSSE =
    /^sse$/i.test(trim(payload.stream_format)) || /text\/event-stream/i.test(headers.get("accept") ?? "")
  let res
  try {
    res = await fetch(url, { ...init, headers, body: JSON.stringify(payload) })
  } catch (e) {
    return Response.json(
      { error: { message: `连接 ModelBest 语音接口失败：${e?.message || e}`, type: "modelbest_speech_error", code: null } },
      { status: 502 },
    )
  }
  // stream_format "sse": the vendor's own event stream goes back as it came
  if (wantsSSE) return res
  try {
    const { audio, usage } = await speechStream(res)
    const out = new Headers({ "content-type": "audio/wav", "content-length": String(audio.length) })
    if (usage) out.set("x-modelbest-usage", JSON.stringify(usage))
    return new Response(audio, { status: 200, headers: out })
  } catch (e) {
    const status = Number(e?.status) >= 400 ? Number(e.status) : 502
    return Response.json(
      { error: { message: e?.message || String(e), type: "modelbest_speech_error", code: e?.code || null } },
      { status },
    )
  }
}

// ---- the plugin --------------------------------------------------------------

export const ModelBestPlugin = async ({ client } = {}) => {
  // A sign-in with a console token asks for it before the API key; the
  // token is normalised and kept in the account's metadata, where usage
  // and checkin read it again.
  const withConsole = {
    type: "api",
    label: "ModelBest API Key（含控制台令牌）",
    prompts: [
      {
        type: "password",
        key: "consoleToken",
        message:
          `ModelBest 控制台令牌 map_token（可留空）。登录 ${consoleLoginUrl()} 后，在浏览器控制台执行 ` +
          `localStorage.getItem('map_token') 获取；API Key 在 ${consoleKeysUrl()}。令牌过期后同样从这里重新登录，` +
          "再点本账号的「Sign in again」粘贴新令牌即可。",
        placeholder: "eyJ…（可留空，之后重新添加账号可补填）",
      },
    ],
    async authorize(inputs) {
      const consoleToken = normalizeConsoleToken(inputs?.consoleToken)
      // an empty field is a key-only account too: no balance card asking
      // for a token the user chose not to give
      const metadata = consoleToken ? { consoleToken } : { consoleOff: true }
      // A token-only "Sign in again" leaves magpie's own API-key field empty;
      // an api method's authorize() that answers no key is then refused
      // ("…'s sign-in gave no key"). Reuse the one saved key so putting in a
      // fresh map_token keeps the account instead of failing. A key the panel
      // passes in inputs (or a brand-new account, with none on disk) still
      // falls through to magpie's own API-key field.
      const key = trim(inputs?.apiKey) || singleStoredApiKey()
      return key ? { type: "success", key, metadata } : { type: "success", metadata }
    },
  }

  const keyOnly = {
    type: "api",
    label: "ModelBest API Key（仅模型）",
    // mark the choice so usage stays quiet rather than asking for a
    // console token this account was added without
    async authorize() {
      const key = singleStoredApiKey()
      return key
        ? { type: "success", key, metadata: { consoleOff: true } }
        : { type: "success", metadata: { consoleOff: true } }
    },
  }

  return {
    config: async (config) => {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM,
        api: v1(),
        ...was,
        models: { ...(was.models ?? {}) },
      }
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const key = apiKeyOf(auth)
        if (!key) return provider?.models ?? {}
        try {
          const list = await liveModels(key)
          const out = {}
          for (const m of list.filter(isChatModel)) out[m.id] = providerModel(m)
          // VoxCPM2 is no model to chat with, but it is ModelBest's
          // text-to-speech model: listed with audio alone as what it
          // gives, so magpie keeps it out of the chat lists and knows it
          // for /v1/audio/speech.
          if (underMagpie()) {
            for (const m of list.filter((x) => x.speech)) out[speechAlias(m.id)] = speechModel(m)
            // its realtime model is the other audio model ModelBest lists:
            // shown in the provider's list as SiliconFlow's audio models
            // are, though no chat request can reach it (WSS /v1/realtime)
            for (const m of list.filter((x) => x.realtime)) out[m.id] = { ...providerModel(m), tool_call: false }
          }
          if (!Object.keys(out).length) return provider?.models ?? {}
          return out
        } catch {
          // an unreadable list leaves the models magpie already had
          return provider?.models ?? {}
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      // magpie's passthrough can hand a plugin the provider-qualified
      // model ("modelbest/MiniCPM-V-…", as Settings' Vision names it);
      // ModelBest wants the bare id, so a vision call would otherwise
      // reach /v1/chat/completions with a model its list doesn't have and
      // answer 404. Rewrite just the model field, leaving the rest of the
      // body as it came.
      async loader() {
        return {
          baseURL: v1(),
          async fetch(input, init = {}) {
            // magpie's /v1/audio/speech: ModelBest answers SSE where
            // OpenAI's clients expect one audio file (speechProxy)
            const url = typeof input === "string" ? input : input?.url ?? String(input)
            let path = ""
            try {
              path = new URL(url).pathname
            } catch {}
            if ((init?.method ?? "GET").toUpperCase() === "POST" && /\/audio\/speech\/?$/i.test(path)) {
              return speechProxy(url, init)
            }
            const raw = init?.body
            let text = ""
            if (typeof raw === "string") text = raw
            else if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) text = Buffer.from(raw).toString("utf8")
            if (text) {
              try {
                const body = JSON.parse(text)
                const model = typeof body?.model === "string" ? body.model : ""
                const prefix = model.startsWith(`${PROVIDER_ID}/`)
                  ? `${PROVIDER_ID}/`
                  : model.startsWith(`${PROVIDER_ID}-plugin/`)
                    ? `${PROVIDER_ID}-plugin/`
                    : ""
                if (prefix) {
                  body.model = model.slice(prefix.length)
                  return fetch(input, { ...init, body: JSON.stringify(body) })
                }
              } catch {}
            }
            return fetch(input, init)
          },
        }
      },
      async usage(getAuth) {
        return readBalance(getAuth)
      },
      async checkin(getAuth) {
        return dailyCheckin(getAuth)
      },
      methods: [withConsole, keyOnly],
    },

    tool: {
      speech: {
        description:
          "Synthesizes speech from text with ModelBest's VoxCPM speech API (POST /v1/audio/speech) and writes a WAV file. " +
          "Use it to read text aloud, create voice-over audio, or clone a voice: pass `ref_audio` with a local WAV file (up to 5 MiB) " +
          "or a data:audio/wav;base64 URI. A voice, emotion or speed can be described at the start of the text, e.g. " +
          "\"(温柔、语速平缓)你好\". Returns the file's absolute path, its size, the model and the API's usage.",
        args: {
          type: "object",
          properties: {
            text: {
              type: "string",
              description: "The text to synthesize, up to 20000 characters. Put a voice description in a prefix, e.g. (温柔)你好。",
            },
            model: {
              type: "string",
              description: "A speech_synthesis model ID from /v1/models; defaults to VoxCPM2 (or MODELBEST_SPEECH_MODEL).",
            },
            voice: { type: "string", description: "Voice name; ModelBest 目前只支持 default，其它值会换回 default。" },
            ref_audio: {
              type: "string",
              description: "Reference WAV for voice cloning: a local .wav path or data:audio/wav;base64,... (max 5 MiB).",
            },
            cfg_value: { type: "number", description: "Guidance strength; the model's own range applies." },
            denoise: { type: "boolean", description: "Denoise the reference audio." },
            do_normalize: { type: "boolean", description: "Normalize the input text." },
            output: {
              type: "string",
              description: "Where to write the WAV. Defaults to a file in the system temp folder; relative paths resolve against magpie's config folder.",
            },
          },
          required: ["text"],
        },
        async execute(args, ctx) {
          return synthesize(args, ctx)
        },
      },
    },
  }
}

export const _internal = {
  PROVIDER_ID,
  normalizeConsoleToken,
  jwtClaims,
  jwtExpiry,
  tokenProblem,
  consoleTokenOf,
  apiKeyOf,
  modelOf,
  isChatModel,
  providerModel,
  speechModel,
  speechAlias,
  underMagpie,
  vendorSpeechModel,
  vendorVoice,
  speechProxy,
  readBalance,
  dailyCheckin,
  parseSSEBlock,
  sseEvents,
  speechStream,
  synthesize,
  wavDataUri,
  apiKeyFromStore,
  authStoreCandidates,
  singleStoredApiKey,
  outputFile,
  formatCredits,
  apiBase,
  consoleBase,
  consoleLoginUrl,
  consoleKeysUrl,
  signInAgain,
  v1,
}
