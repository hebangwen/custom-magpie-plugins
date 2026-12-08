// magpie 插件：百度千帆平台 AI 搜索（Baidu AI Search）的搜索供应商。
//
// 注册进 magpie Settings → Models → 搜索 API 的可选列表（插件宿主的
// search hook），agent 发起联网搜索时由 magpie 自动路由到这里。
//
// 千帆 v2 接口（POST https://qianfan.baidubce.com/v2/ai_search[/lite][/chat]），
// 用应用 API Key（bce-v3/ALTAK-…/…）做 Bearer 鉴权：
//   • /v2/ai_search       标准版，返回 search_results
//   • /v2/ai_search/lite  轻量版，更快更便宜
//   • /v2/ai_search/chat  标准版 + 大模型参考答案 referenced_answer
//
// Key 在 magpie 搜索 API 条目里填（或 QIANFAN_API_KEY 环境变量兜底）；
// 条目 URL 栏可填自定义代理（贴成完整接口地址也会被拉回根）。
//
// execute 返回宿主要求的形状：数组或 { results: [...] }，每项
// { title, url, text, age }；带 status 抛错时宿主转成 { status, error }。

const DEFAULT_BASE = "https://qianfan.baidubce.com"
const DEFAULT_SEARCH_SOURCE = "baidu_search"
const SEARCH_SOURCES = ["baidu_search", "baidu_search_v2"]
const EDITIONS = ["standard", "lite"]
const RECENCY = ["week", "month", "semiyear", "year"]
const WEB_TOPK_MAX = 50
const SNIPPET_MAX = 4000

// ---- helpers ----------------------------------------------------------------

function trim(v) {
  return typeof v === "string" ? v.trim() : ""
}

function env(name) {
  return trim(process.env[name])
}

// base 只留协议+主机根，贴错成 /v2/ai_search/… 也能拉回根。
function rootOf(raw) {
  return raw.replace(/[?#].*$/, "").replace(/\/v2\/ai_search(\/chat)?(\/lite)?\/?$/, "").replace(/\/+$/, "")
}

// URL 优先级：Settings 条目 URL 栏 > QIANFAN_API_BASE > options.apiBase > 官方根。
function apiBase(url, options) {
  return rootOf(trim(url) || env("QIANFAN_API_BASE") || trim(options?.apiBase) || DEFAULT_BASE)
}

function keyOf(key, options) {
  return trim(key) || env("QIANFAN_API_KEY") || trim(options?.apiKey)
}

// ---- request ----------------------------------------------------------------

function endpointOf(options) {
  const lite = trim(options?.edition).toLowerCase() === "lite" ? "/lite" : ""
  const chat = options?.answer === true ? "/chat" : ""
  return `/v2/ai_search${chat}${lite}`
}

function strList(v) {
  if (Array.isArray(v)) return v.map(trim).filter(Boolean)
  if (typeof v === "string" && v.trim()) return [v.trim()]
  return []
}

// 千帆搜索请求体：query 必填；配额按 Settings 传来的 count 缩放；
// site/block/recency 等从插件 options 取默认值。
function buildBody(query, count, options) {
  const body = { messages: [{ role: "user", content: trim(query) }] }
  const source = trim(options?.searchSource).toLowerCase()
  body.search_source = SEARCH_SOURCES.includes(source) ? source : DEFAULT_SEARCH_SOURCE

  const n = Math.round(Number(count))
  const topK = Number.isFinite(n) && n > 0 ? Math.min(WEB_TOPK_MAX, n) : 20
  body.resource_type_filter = [{ type: "web", top_k: topK }]

  const site = strList(options?.site)
  if (site.length) body.search_filter = { match: { site } }

  const block = strList(options?.block)
  if (block.length) body.block_websites = block

  const recency = trim(options?.recency).toLowerCase()
  if (RECENCY.includes(recency)) body.search_recency_filter = recency

  if (options?.safeSearch === true) body.safe_search = true
  return body
}

class VendorError extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.name = "VendorError"
    Object.assign(this, extra)
  }
}

async function raise(status, payload) {
  const code = trim(payload?.error_code) || trim(payload?.code) || String(status)
  const msg = trim(payload?.error_msg) || trim(payload?.message) || "千帆接口返回错误"
  let hint = ""
  if (status === 401 || status === 403 || /IAM认证失败|认证失败/i.test(msg)) {
    hint =
      " —— API Key 无效或未开通 AI 搜索服务。到千帆控制台 https://console.bce.baidu.com/iam/#/iam/apikey/list " +
      "创建 API Key（形如 bce-v3/ALTAK-…/…），并确认开通「AI搜索」。"
  } else if (status === 429) {
    hint = " —— 触发限流，稍后重试或降低调用频率。"
  } else if (status === 402) {
    hint = " —— 欠费或免费额度用尽，去千帆控制台充值/领取资源。"
  }
  throw new VendorError(`千帆 AI 搜索 ${status}（${code}）：${msg}${hint}`, { status, code })
}

// 千帆一条结果 → 宿主 pages 形状（title/url/text/age）。
function toPage(r) {
  const text = trim(r?.content)
  return {
    title: trim(r?.title) || trim(r?.url) || "(无标题)",
    url: trim(r?.url),
    text: text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX)}…` : text,
    age: trim(r?.publish_date) || trim(r?.date),
  }
}

// ---- execute ----------------------------------------------------------------

async function search({ query, count, key, url }, ctx, options) {
  const apiKey = keyOf(key, options)
  if (!apiKey) {
    // 无 status：宿主原样抛出，提示填哪里。
    throw new VendorError(
      "缺少千帆 API Key。在 magpie Settings → Models → 搜索 API 的本条目里填 Key，" +
        "或设置环境变量 QIANFAN_API_KEY。Key 在 https://console.bce.baidu.com/iam/#/iam/apikey/list 创建（格式 bce-v3/ALTAK-…）。",
      { code: "no_key" },
    )
  }
  const res = await fetch(`${apiBase(url, options)}${endpointOf(options)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(buildBody(query, count, options)),
    signal: ctx?.abort,
  })
  let data = null
  try {
    data = await res.json()
  } catch {
    /* 非 JSON 错误页按状态码兜底 */
  }
  if (!res.ok) return raise(res.status, data)

  const chatAnswer = trim(data?.referenced_answer)
  // 千帆现在把网页结果放在 `references`（旧版是 search_results），两者都兼容
  const raw = Array.isArray(data?.references)
    ? data.references
    : (Array.isArray(data?.search_results) ? data.search_results : [])
  const results = raw.map(toPage).filter((p) => p.url)
  if (chatAnswer) {
    // 答案版：参考答案放最前，正文空、无 url，宿主按普通一条带过。
    results.unshift({ title: "千帆参考答案", url: "", text: chatAnswer, age: "" })
  }
  return { results }
}

// ---- plugin -----------------------------------------------------------------

export const QianfanSearchPlugin = async (_input, options = {}) => ({
  search: {
    "baidu-ai-search": {
      name: "百度千帆 AI 搜索",
      keysURL: "https://console.bce.baidu.com/iam/#/iam/apikey/list",
      // 条目带 URL 栏：代理/私有网关场景覆盖官方地址。
      url: true,
      async execute(args, ctx) {
        return search(args, ctx, options)
      },
    },
  },
})

export const _internal = {
  DEFAULT_BASE,
  SEARCH_SOURCES,
  EDITIONS,
  RECENCY,
  WEB_TOPK_MAX,
  VendorError,
  trim,
  rootOf,
  apiBase,
  keyOf,
  endpointOf,
  strList,
  buildBody,
  raise,
  toPage,
  search,
}
