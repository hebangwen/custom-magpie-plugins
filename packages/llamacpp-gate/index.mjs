/**
 * magpie-llamacpp-gate — a readiness barrier in front of an already-running llama-server.
 *
 * The provider it replaces points straight at http://127.0.0.1:<port>/v1. While llama-server is
 * still loading the GGUF it answers every request with 503 + `{"error":{"message":"Loading model"}}`,
 * and an agent that hits that window treats the turn as failed. This plugin registers a provider
 * with the same models, forwards each request to the real server, and holds it until the server can
 * actually serve — so warm-up costs latency, never a failure.
 *
 * It never starts or stops llama-server. Process lifetime stays where it already lives.
 */

const PROVIDER = "llamacpp-gate"
const PROVIDER_NAME = "llama.cpp (gate)"
const SDK = "@ai-sdk/openai-compatible"

const DEFAULT_TIMEOUT_SECONDS = 180
const HEALTH_TIMEOUT_MS = 2000
const POLL_INTERVAL_MS = 400
const DEFAULT_FAKE_KEY = "llamacpp"

/* Bodies llama-server uses to say "not yet". Matched as a set, not one by one: any single phrase
   here can also appear in a genuine upstream error, all of them together only mean "still loading". */
const LOADING_PHRASES = ["loading model", "loading the model", "model is loading", "loading weights"]

const RETRY_WINDOW = "X-Magpie-Gate-Retries"
const WAIT_HEADER = "X-Magpie-Gate-Waited-Ms"

function sleep(ms, signal) {
  return new Promise((done) => {
    const timer = setTimeout(done, ms)
    const abort = () => {
      clearTimeout(timer)
      done()
    }
    if (signal?.aborted) return abort()
    signal?.addEventListener("abort", abort, { once: true })
  })
}

function optionalString(value) {
  const text = String(value ?? "").trim()
  return text || ""
}

function positiveNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/* Typed models are the source of truth. Anything the caller names that is not in the map is forwarded
   with the name unchanged — llama-server resolves ids itself (--alias, or the GGUF path as id). */
function buildModels(options) {
  const listed = Array.isArray(options.models) ? options.models.filter((row) => row && row.id) : []
  const models = {}
  for (const row of listed) {
    const id = String(row.id)
    const context = positiveNumber(row.limit?.context, 8192)
    models[id] = {
      name: String(row.name ?? id),
      limit: {
        context: Math.trunc(context),
        output: Math.trunc(positiveNumber(row.limit?.output, Math.min(2048, Math.max(256, context / 2)))),
      },
      tool_call: row.tool_call !== false,
      reasoning: row.reasoning === true,
    }
  }
  return models
}

function createGate(settings) {
  const base = optionalString(settings.baseUrl || settings.url).replace(/\/+$/, "")
  if (!base) throw new Error('llamacpp-gate: set "baseUrl" (for example http://127.0.0.1:8080/v1)')
  const health = base.endsWith("/v1") ? `${base.slice(0, -3)}/health` : `${base}/health`
  const timeoutMs = positiveNumber(settings.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS) * 1000
  const key = optionalString(settings.apiKey) || DEFAULT_FAKE_KEY
  const stats = { forwarded: 0, waited: 0, retried: 0, longestWaitMs: 0 }

  async function healthOk() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
    try {
      const response = await fetch(health, { signal: controller.signal, headers: { accept: "application/json" } })
      const text = await response.text()
      if (response.status !== 200) return false
      /* llama-server answers /health with {"status":"ok"} once warm, {"status":"loading model"} before.
         An empty or unparseable body is treated as ready: the authoritative check is the request itself. */
      try {
        const body = JSON.parse(text)
        return !(body && typeof body.status === "string" && body.status !== "ok")
      } catch {
        return true
      }
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async function looksLikeWarming(response) {
    if (response.status !== 503) return false
    try {
      const text = await response.clone().text()
      const lower = text.toLowerCase()
      return LOADING_PHRASES.some((phrase) => lower.includes(phrase))
    } catch {
      return false
    }
  }

  /* Reading a 503 body is only safe while the request is still alive. When the caller aborted mid-wait
     the clone never settles, so the original body locks and cannot be handed on — rebuild it instead
     of throwing at the caller. */
  async function resendable(response, signal) {
    if (!signal?.aborted) return response
    try {
      response.body?.cancel?.()
    } catch {}
    const headers = new Headers(response.headers)
    const text = await response.text().catch(() => "")
    return new Response(text, { status: response.status, statusText: response.statusText, headers })
  }

  async function waitUntilReady(signal) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted) return false
      if (await healthOk()) return true
      await sleep(POLL_INTERVAL_MS, signal)
    }
    return healthOk()
  }

  async function forward(input, init) {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const target = new URL(request.url)
    const baseUrl = new URL(base)
    const prefix = baseUrl.pathname.replace(/\/+$/, "")
    /* Accept both the SDK's shape (base + "/chat/completions") and a /v1-prefixed path, so one
       forwarder serves providers declared with or without the version segment. */
    const suffix = target.pathname.startsWith(prefix + "/") ? target.pathname.slice(prefix.length) : target.pathname
    const url = `${base}${suffix.startsWith("/") ? suffix : `/${suffix}`}${target.search}`
    const headers = new Headers(request.headers)
    headers.set("authorization", `Bearer ${key}`)
    headers.delete("host")
    headers.delete("content-length")
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined
    return fetch(url, {
      method: request.method,
      headers,
      body,
      duplex: body ? "half" : undefined,
      signal: request.signal,
    })
  }

  async function handle(input, init) {
    const started = Date.now()
    const signal = input?.signal ?? init?.signal
    let attempt = await forward(input, init)
    let retries = 0
    /* Two layers on purpose. The health probe catches "still loading" before a byte of the request
       body is spent; the 503 retry catches the window between probe and arrival, and any server that
       does not implement /health at all. */
    while (await looksLikeWarming(attempt)) {
      retries += 1
      stats.retried += 1
      if (signal?.aborted || Date.now() - started > timeoutMs) break
      const ready = await waitUntilReady(signal)
      if (!ready) break
      attempt = await forward(input, init)
    }
    const waited = Date.now() - started
    if (waited > 500) {
      stats.waited += 1
      stats.longestWaitMs = Math.max(stats.longestWaitMs, waited)
      console.log(`[llamacpp-gate] held a request ${waited} ms until llama-server was ready (${retries} retries)`)
    }
    await resendable(attempt, signal).then((final) => (attempt = final))
    stats.forwarded += 1
    const out = new Headers(attempt.headers)
    for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection"]) out.delete(name)
    out.set(WAIT_HEADER, String(waited))
    if (retries) out.set(RETRY_WINDOW, String(retries))
    const response = new Response(attempt.body, {
      status: attempt.status,
      statusText: attempt.statusText,
      headers: out,
    })
    /* The body is streamed, not buffered: SSE deltas reach the agent as they arrive. */
    return response
  }

  return { handle, stats, base, health }
}

export async function LlamaCppGatePlugin(input, options = {}) {
  const settings = options && typeof options === "object" ? options : {}
  const gate = createGate(settings)
  const models = buildModels(settings)
  const signIn = settings.signIn !== false

  if (signIn) {
    try {
      await input?.client?.auth?.set({ path: { id: PROVIDER }, body: { type: "api", key: DEFAULT_FAKE_KEY } })
    } catch (error) {
      console.error(`[llamacpp-gate] sign-in skipped: ${error?.message ?? error}`)
    }
  }

  return {
    config: async (config) => {
      config.provider ??= {}
      config.provider[PROVIDER] ??= {
        name: optionalString(settings.name) || PROVIDER_NAME,
        npm: SDK,
        api: gate.base,
        ...(Object.keys(models).length ? { models } : {}),
      }
    },
    auth: {
      provider: PROVIDER,
      maxConcurrency: Math.max(1, Math.trunc(positiveNumber(settings.maxConcurrency, 4))),
      methods: [{ type: "api", label: "This machine", placeholder: DEFAULT_FAKE_KEY, prompts: [] }],
      loader: async () => ({
        baseURL: gate.base,
        apiKey: optionalString(settings.apiKey) || DEFAULT_FAKE_KEY,
        fetch: (request, init) => gate.handle(request, init),
      }),
      usage: async () => ({ plan: "local", windows: [] }),
    },
    provider: {
      id: PROVIDER,
      models: async (provider) => ({ ...(provider?.models ?? {}), ...models }),
    },
  }
}

export default LlamaCppGatePlugin
