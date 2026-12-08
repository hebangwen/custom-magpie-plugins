// The browser-facing half of Overleaf: the same routes its web app calls,
// with the session cookie and the CSRF token those routes require.
//
// Two things here are not obvious:
//   • every mutation needs `x-csrf-token`, which is only readable from a
//     rendered page (`GET /project`), not from an API call;
//   • Overleaf answers a dead session with a redirect to /login, so following
//     redirects blindly would hand back a login page and look like success.
import { OverleafError, authExpired, retryable } from "./errors.mjs"

export const USER_AGENT = "magpie-overleaf-plugin/0.2 (+https://usemagpie.ai)"

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])

export class HttpClient {
  #baseUrl
  #jar
  #timeoutMs
  #fetch
  #csrf = ""
  #userId = ""

  constructor({ baseUrl, jar, timeoutMs = 30_000, fetcher } = {}) {
    this.#baseUrl = String(baseUrl || "https://www.overleaf.com").replace(/\/+$/, "")
    this.#jar = jar
    this.#timeoutMs = timeoutMs
    this.#fetch = fetcher || globalThis.fetch
  }

  get baseUrl() {
    return this.#baseUrl
  }

  get userId() {
    return this.#userId
  }

  get jar() {
    return this.#jar
  }

  url(path) {
    return `${this.#baseUrl}${path}`
  }

  // ---- the CSRF token -------------------------------------------------------

  // The token comes from a project page's meta tags, which also say who is
  // signed in: one request answers "am I in" as well as "what is the token".
  async bootstrap(force = false) {
    if (this.#csrf && !force) return this.#csrf
    const res = await this.request("GET", "/project", { skipCsrf: true, allowRedirect: false })
    const html = res.text
    const token = /<meta\s+name="ol-csrfToken"\s+content="([^"]+)"/i.exec(html)?.[1] || ""
    const user = /<meta\s+name="ol-user_id"\s+content="([^"]+)"/i.exec(html)?.[1] || ""
    if (!token) {
      throw authExpired(res.status >= 300 ? "被重定向到登录页" : "页面上没有 CSRF token")
    }
    this.#csrf = token
    if (user) this.#userId = user
    return token
  }

  // ---- one request ----------------------------------------------------------

  async request(method, path, options = {}) {
    const url = this.url(path)
    const headers = {
      "user-agent": USER_AGENT,
      // The jar decides which cookies this URL may see; an empty header is
      // left out entirely so the server does not read a blank session.
      ...(this.#jar.header(url) ? { cookie: this.#jar.header(url) } : {}),
      ...(options.headers || {}),
    }
    if (!options.skipCsrf && method !== "GET" && method !== "HEAD") {
      headers["x-csrf-token"] = await this.bootstrap()
    }
    if (options.json !== undefined) {
      headers["content-type"] = "application/json"
      headers.accept = "application/json"
    } else if (!headers.accept) {
      headers.accept = options.accept || "*/*"
    }

    const timeout = options.timeoutMs ?? this.#timeoutMs
    const signal = AbortSignal.timeout(timeout)
    let res
    try {
      res = await this.#fetch(url, {
        method,
        headers,
        body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
        redirect: "manual",
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw retryable("TIMEOUT", `${method} ${path} 超时（${Math.round(timeout / 1000)} 秒）。`)
      throw retryable("REMOTE_ERROR", `连不上 Overleaf：${error?.message || error}`)
    }

    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : []
    if (setCookies.length > 0 && this.#jar.merge(setCookies, url)) this.#jar.persist()

    const location = res.headers.get("location") || ""
    if (REDIRECT_CODES.has(res.status)) {
      // Overleaf's API does not redirect on success; a redirect is the login wall.
      throw authExpired(`被重定向到 ${location || "未知位置"}`)
    }

    const text = options.binary ? "" : await res.text()

    if (res.status === 401) throw authExpired(`HTTP 401`)
    if (res.status === 403) {
      // A stale CSRF token is the one 403 worth retrying: refresh it once.
      if (!options.retriedCsrf && /csrf|invalid token/i.test(text)) {
        this.#csrf = ""
        await this.bootstrap(true)
        return this.request(method, path, { ...options, retriedCsrf: true })
      }
      throw new OverleafError("PERMISSION_DENIED", `Overleaf 拒绝了这个操作（HTTP 403）。`)
    }
    if (res.status === 429) throw retryable("RATE_LIMITED", "Overleaf 限流了（HTTP 429），等一会儿再试。")
    if (res.status === 404) throw new OverleafError("NOT_FOUND", `Overleaf 说找不到：${path}`)
    if (res.status >= 500) throw retryable("REMOTE_ERROR", `Overleaf 出错（HTTP ${res.status}）。`)

    if (!res.ok && options.allowStatus !== true) {
      throw new OverleafError("REMOTE_ERROR", `Overleaf 回了 HTTP ${res.status}：${text.slice(0, 200)}`)
    }

    return { status: res.status, headers: res.headers, text, bytes: options.binary ? Buffer.from(await res.arrayBuffer()) : undefined }
  }

  async getJson(path, options) {
    const res = await this.request("GET", path, { ...options, accept: "application/json" })
    return parseJson(res.text, path)
  }

  async postJson(path, body, options) {
    const res = await this.request("POST", path, { ...options, json: body ?? {}, accept: "application/json" })
    return res.text ? parseJson(res.text, path) : {}
  }

  async getText(path, options) {
    const res = await this.request("GET", path, options)
    return res.text
  }

  async getBytes(path, options) {
    const res = await this.request("GET", path, { ...options, binary: true })
    return Buffer.isBuffer(res.bytes) ? res.bytes : Buffer.alloc(0)
  }
}

export function parseJson(text, what = "Overleaf") {
  try {
    return JSON.parse(text)
  } catch {
    throw new OverleafError("PROTOCOL_UNSUPPORTED", `${what} 返回的不是 JSON（前 80 字：${String(text).slice(0, 80)}）。`)
  }
}