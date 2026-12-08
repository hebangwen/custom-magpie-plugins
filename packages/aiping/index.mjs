// AI Ping (aiping.cn) as an OpenCode / magpie provider plugin.
//
// AI Ping is a metered relay in front of many vendors' models: one API key,
// an OpenAI-compatible endpoint at https://aiping.cn/api/v1, and a wallet
// paid per call. Beyond the relay itself this plugin:
//
//   • lists the models AI Ping serves (GET /api/v1/models needs no key),
//     keeping the text and vision ones and dropping image, video, audio,
//     embedding and reranker models a chat provider cannot drive;
//   • shows what is left of the wallet on magpie's Usage page, the tray and
//     the provider card (GET /api/v1/user/remain/points), told apart into
//     the granted credit and the money topped up, which is the whole of
//     what AI Ping publishes about an account's usage: there is no bill or
//     per-call history endpoint. magpie keeps its own balance history, so
//     the card still draws the spending trend and says when it runs out.
//
// The account is an API key created in AI Ping's console (it looks like
// QC-…). Nothing else is needed: balance and model list take that key. A key
// AI Ping refuses (deleted, disabled, mistyped) is answered 401: the usage
// read then says `signIn: "expired"`, so magpie marks the account as needing
// a sign-in again and its row in Providers offers "Sign in again" — with the
// console's login and API key pages spelled out in the words beside it, a
// new key is a copy, a paste and no removed account. Any other failure (a
// network, a 5xx, a business code) leaves the sign-in as it was.

const PROVIDER_ID = "aiping"
const PROVIDER_NAME = "AI Ping"
const NPM = "@ai-sdk/openai-compatible"
const DEFAULT_API = "https://aiping.cn/api/v1"
const MODEL_TTL_MS = 5 * 60_000
const BALANCE_TIMEOUT_MS = 15_000
const MODELS_TIMEOUT_MS = 15_000

const trim = (v) => (typeof v === "string" ? v.trim() : "")

// apiBase is the root every path below hangs off: https://aiping.cn/api/v1.
// A pasted endpoint is easy to mistake for it, so …/chat/completions,
// …/models and …/user/remain/points are taken back to the root rather than
// joined into …/models/v1.
function apiBase() {
  let base = (trim(process.env.AIPING_API_BASE) || DEFAULT_API).replace(/[?#].*$/, "").replace(/\/+$/, "")
  base = base.replace(/\/(?:chat\/completions|responses|models|user\/remain\/points)$/i, "")
  return base.replace(/\/+$/, "")
}

const endpoint = (path) => `${apiBase()}${path}`

// siteOrigin is where AI Ping's own site is: the root of the API's address,
// so a relay given through AIPING_API_BASE keeps its own console.
function siteOrigin() {
  try {
    return new URL(apiBase()).origin
  } catch {
    return "https://aiping.cn"
  }
}

// loginUrl is where a person signs in again, and keysUrl the page a key is
// made on: both go on every message that says the key was refused, so the
// address is there to click or copy when the old key no longer works.
const loginUrl = () => `${siteOrigin()}/login`
const keysUrl = () => `${siteOrigin()}/user/apikey`

function signInAgain() {
  return (
    `重新登录：${loginUrl()} → 登录后在 ${keysUrl()} 新建或复制一枚 Key，` +
    "再到 Providers → AI Ping 账号行点「Sign in again」粘贴即可（无需先删除账号）。"
  )
}

function apiKeyOf(auth) {
  if (!auth || typeof auth !== "object") return ""
  return trim(auth.key) || trim(auth.access) || trim(auth.apiKey)
}

function num(v) {
  const n = typeof v === "string" ? Number(v) : v
  return typeof n === "number" && Number.isFinite(n) ? n : undefined
}

function money(n) {
  return (n === 0 ? 0 : n).toFixed(2)
}

// ---- models ------------------------------------------------------------------

function modelType(m) {
  return trim(m?.model_type).toLowerCase()
}

// The model list mixes chat, vision, image, video, audio, embedding and
// reranker models. A chat-completions provider drives the first two only;
// one the platform marked status: false is withdrawn from sale and left out.
function isTextModel(m) {
  if (m?.status === false) return false
  const kinds = modelType(m).split(",").map((s) => s.trim())
  return kinds.includes("llm") || kinds.includes("vlm")
}

// context is the largest window AI Ping lists for the model: a request is
// routed to whichever vendor serves it, and the widest one is what the
// platform can take.
function contextOf(m) {
  const range = Array.isArray(m?.context_length_range) ? m.context_length_range.map(num) : []
  const sizes = range.filter((n) => n !== undefined && n > 0)
  return sizes.length ? Math.max(...sizes) : 0
}

function providerModel(m) {
  const vision = modelType(m).split(",").map((s) => s.trim()).includes("vlm")
  const context = contextOf(m)
  const out = {
    id: m.id,
    name: m.id,
    tool_call: true,
    modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
  }
  if (context > 0) out.limit = { context }
  if (vision) out.attachment = true
  return out
}

let modelsCache = { at: 0, base: "", models: null }

function resetModelsCache() {
  modelsCache = { at: 0, base: "", models: null }
}

async function liveModels() {
  const base = apiBase()
  const now = Date.now()
  if (modelsCache.models && modelsCache.base === base && now - modelsCache.at < MODEL_TTL_MS) {
    return modelsCache.models
  }
  const res = await fetch(endpoint("/models"), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`AI Ping answered ${res.status} for its model list`)
  const body = await res.json()
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
  const models = rows.filter((m) => m && typeof m.id === "string" && isTextModel(m))
  if (!models.length) throw new Error("AI Ping listed no text models")
  modelsCache = { at: now, base, models }
  return models
}

function defaultModels() {
  // Served by AI Ping today (GET /api/v1/models); they fill the picker
  // before the live list arrives and when it cannot be read.
  const text = { tool_call: true, modalities: { input: ["text"], output: ["text"] } }
  const vision = {
    tool_call: true,
    attachment: true,
    modalities: { input: ["text", "image"], output: ["text"] },
  }
  return {
    "DeepSeek-V3": { ...text, id: "DeepSeek-V3", name: "DeepSeek-V3", limit: { context: 131072 } },
    "Qwen3-32B": { ...text, id: "Qwen3-32B", name: "Qwen3-32B", limit: { context: 131072 } },
    "GLM-4.5": { ...text, id: "GLM-4.5", name: "GLM-4.5", limit: { context: 131072 } },
    "GLM-4.5V": { ...vision, id: "GLM-4.5V", name: "GLM-4.5V", limit: { context: 131072 } },
  }
}

// ---- usage (wallet) ----------------------------------------------------------

// UNAUTHORIZED is a key AI Ping refused: the account is marked lapsed
// (signIn: "expired"), so its row in Providers offers "Sign in again" and
// names where to sign in, rather than only a card that says the balance
// failed.
const UNAUTHORIZED = () => `AI Ping 拒绝了这枚 API Key（401，已删除、禁用或写错）。${signInAgain()}`

async function readBalance(getAuth) {
  const auth = await getAuth()
  const key = apiKeyOf(auth)
  if (!key) return { plan: "AI Ping 按量计费", error: `未登录 AI Ping。${signInAgain()}`, signIn: "expired" }
  let res
  try {
    res = await fetch(endpoint("/user/remain/points"), {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    })
  } catch (e) {
    return { plan: "AI Ping 按量计费", error: `查询余额失败：${e?.message || e}`, signIn: "kept" }
  }
  if (res.status === 401) return { plan: "AI Ping 按量计费", error: UNAUTHORIZED(), signIn: "expired" }
  if (!res.ok) return { plan: "AI Ping 按量计费", error: `AI Ping 余额接口返回 ${res.status}`, signIn: "kept" }

  let body
  try {
    body = await res.json()
  } catch {
    return { plan: "AI Ping 按量计费", error: "AI Ping 余额接口返回的不是 JSON", signIn: "kept" }
  }
  // {"code":0,"msg":"OK","data":{"gift_remain":10.5,"recharge_remain":89.5,"total_remain":100}}
  const code = num(body?.code)
  if (code === 401) return { plan: "AI Ping 按量计费", error: UNAUTHORIZED(), signIn: "expired" }
  if (code !== undefined && code !== 0) {
    return { plan: "AI Ping 按量计费", error: trim(body?.msg) || `AI Ping 返回错误码 ${body?.code}`, signIn: "kept" }
  }
  const data = body?.data && typeof body.data === "object" ? body.data : body && typeof body === "object" ? body : {}
  const gift = num(data.gift_remain)
  const recharge = num(data.recharge_remain)
  const total = num(data.total_remain) ?? (gift !== undefined && recharge !== undefined ? gift + recharge : undefined)
  if (total === undefined) {
    return { plan: "AI Ping 按量计费", error: "AI Ping 没有返回余额金额", signIn: "kept" }
  }

  // magpie reads the first amount of this string for the card's trend and
  // its runs-out estimate (BalanceNumber), so the total comes first and the
  // split follows in parentheses, which that reading ignores.
  let balance = `¥${money(total)}`
  if (total <= 0) {
    balance = `${balance}（余额已用尽，请到 aiping.cn 充值）`
  } else if (gift !== undefined && recharge !== undefined && (gift > 0 || recharge > 0)) {
    const parts = []
    if (gift > 0) parts.push(`赠送 ${money(gift)}`)
    if (recharge > 0) parts.push(`充值 ${money(recharge)}`)
    if (parts.length) balance = `${balance}（${parts.join(" · ")}）`
  }
  return { plan: "AI Ping 按量计费", balance, signIn: "kept" }
}

// ---- plugin ------------------------------------------------------------------

export const AipingPlugin = async () => ({
  config: async (config) => {
    config.provider ??= {}
    const was = config.provider[PROVIDER_ID] ?? {}
    // The starter list fills an empty picker only: a user who removed a
    // model from the provider keeps it removed.
    const models = was.models && Object.keys(was.models).length ? was.models : defaultModels()
    config.provider[PROVIDER_ID] = {
      name: PROVIDER_NAME,
      npm: NPM,
      api: apiBase(),
      ...was,
      models,
    }
  },

  provider: {
    id: PROVIDER_ID,
    async models(provider) {
      const kept = provider?.models ?? {}
      try {
        const list = await liveModels()
        return Object.fromEntries(list.map((m) => [m.id, providerModel(m)]))
      } catch {
        // an unreadable list leaves the models magpie already had
        return kept
      }
    },
  },

  auth: {
    provider: PROVIDER_ID,
    methods: [{ type: "api", label: "AI Ping API Key", placeholder: "QC-…" }],
    // magpie can hand the plugin a provider-qualified model
    // ("aiping/DeepSeek-V3"); AI Ping wants the bare id, so a request is
    // otherwise answered 404 by the relay. Rewrite just that field and
    // leave the rest of the body as it came.
    async loader() {
      return {
        baseURL: apiBase(),
        async fetch(input, init = {}) {
          const raw = init?.body
          let text = ""
          if (typeof raw === "string") text = raw
          else if (raw instanceof Uint8Array) text = new TextDecoder().decode(raw)
          if (text) {
            try {
              const body = JSON.parse(text)
              const model = typeof body?.model === "string" ? body.model : ""
              for (const prefix of [`${PROVIDER_ID}/`, `${PROVIDER_ID}-plugin/`]) {
                if (model.startsWith(prefix)) {
                  body.model = model.slice(prefix.length)
                  return fetch(input, { ...init, body: JSON.stringify(body) })
                }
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
  },
})

export const _internal = {
  apiBase,
  siteOrigin,
  loginUrl,
  keysUrl,
  signInAgain,
  isTextModel,
  contextOf,
  providerModel,
  readBalance,
  liveModels,
  resetModelsCache,
}

export default AipingPlugin
