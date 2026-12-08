// A cookie jar for one origin, in the format Overleaf's own tools use: the
// Netscape `cookies.txt` that every browser exports. No third-party jar
// library, and no parsing beyond what the format and Set-Cookie actually say.
//
// The jar keeps its file, so a refreshed cookie (Overleaf slides the session's
// expiry on every request) is written back — that is what keeps a resume
// session alive between runs.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { mkdirSync } from "node:fs"

const MAX_COOKIES = 200

/** True when `host` may receive `domain`'s cookies. */
function domainMatches(host, domain) {
  const bare = domain.replace(/^\./, "").toLowerCase()
  const h = host.toLowerCase()
  return h === bare || h.endsWith(`.${bare}`)
}

function entryFromSetCookie(header, url) {
  const [pair, ...attributes] = String(header).split(";")
  const eq = pair.indexOf("=")
  if (eq <= 0) return undefined
  const cookie = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    domain: url.hostname,
    includeSubdomains: false,
    path: "/",
    secure: false,
    expires: 0,
  }
  for (const attribute of attributes) {
    const [rawName, ...rest] = attribute.split("=")
    const name = rawName.trim().toLowerCase()
    const value = rest.join("=").trim()
    if (name === "domain" && value) {
      cookie.domain = value
      cookie.includeSubdomains = true
    } else if (name === "path" && value) {
      cookie.path = value
    } else if (name === "secure") {
      cookie.secure = true
    } else if (name === "max-age" && /^-?\d+$/.test(value)) {
      cookie.expires = Math.floor(Date.now() / 1000) + Number(value)
    } else if (name === "expires" && value) {
      const at = Date.parse(value)
      if (Number.isFinite(at)) cookie.expires = Math.floor(at / 1000)
    }
  }
  return cookie
}

export class CookieJar {
  #cookies = []
  #file = ""

  constructor(cookies = [], file = "") {
    this.#cookies = cookies.filter((c) => c && c.name)
    this.#file = file
  }

  /** Reads a Netscape cookies.txt, or returns undefined when there is no such file. */
  static load(file) {
    if (!file || !existsSync(file)) return undefined
    let text
    try {
      text = readFileSync(file, "utf8")
    } catch {
      return undefined
    }
    const cookies = []
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trimEnd()
      if (!line) continue
      // `#HttpOnly_` is the format's way of marking an HttpOnly cookie; any
      // other `#` line is a comment (including the file's own preamble).
      if (line.startsWith("#") && !line.startsWith("#HttpOnly_")) continue
      const fields = line.split("\t")
      if (fields.length < 7) continue
      const [rawDomain, includeSubdomains, path, secure, expires, name, ...value] = fields
      cookies.push({
        domain: rawDomain.replace(/^#HttpOnly_/, ""),
        includeSubdomains: includeSubdomains.toUpperCase() === "TRUE",
        path: path || "/",
        secure: secure.toUpperCase() === "TRUE",
        expires: Number(expires) || 0,
        name,
        value: value.join("\t"),
      })
      if (cookies.length >= MAX_COOKIES) break
    }
    return new CookieJar(cookies, file)
  }

  /** Builds a jar from a bare session cookie, for people who copy one value. */
  static fromSession(session, origin) {
    const url = new URL(origin)
    return new CookieJar(
      [{ domain: url.hostname, includeSubdomains: true, path: "/", secure: url.protocol === "https:", expires: 0, name: "overleaf_session2", value: session.trim() }],
      "",
    )
  }

  get file() {
    return this.#file
  }

  get size() {
    return this.#cookies.length
  }

  /** The `Cookie` header value for a URL, skipping what expired or does not apply. */
  header(url) {
    const target = url instanceof URL ? url : new URL(url)
    const now = Math.floor(Date.now() / 1000)
    return this.#cookies
      .filter((c) => c && (c.expires === 0 || c.expires > now))
      .filter((c) => domainMatches(target.hostname, c.domain))
      .filter((c) => target.pathname.startsWith(c.path || "/"))
      .filter((c) => !c.secure || target.protocol === "https:")
      .map((c) => `${c.name}=${c.value}`)
      .join("; ")
  }

  /** When the named cookie expires (epoch ms), or undefined when it is a session cookie. */
  expiryOf(name) {
    const cookie = this.#cookies.find((c) => c.name === name && c.expires > 0)
    return cookie ? cookie.expires * 1000 : undefined
  }

  /** Merges a response's Set-Cookie headers in, replacing same-named cookies. */
  merge(setCookies, url) {
    if (!setCookies || setCookies.length === 0) return false
    const target = url instanceof URL ? url : new URL(url)
    let changed = false
    for (const header of setCookies) {
      const cookie = entryFromSetCookie(header, target)
      if (!cookie) continue
      // The jar may hold a domain-wide cookie (`.overleaf.com`) that this host
      // just refreshed as a host-only one; keeping both would send the stale
      // value alongside the new one.
      const at = this.#cookies.findIndex(
        (c) =>
          c.name === cookie.name &&
          (c.domain === cookie.domain || domainMatches(target.hostname, c.domain)) &&
          (c.path || "/") === (cookie.path || "/"),
      )
      if (at >= 0) this.#cookies[at] = cookie
      else if (this.#cookies.length < MAX_COOKIES) this.#cookies.push(cookie)
      changed = true
    }
    return changed
  }

  /** Writes the jar back to its file, atomically and readable only by its owner. */
  persist() {
    if (!this.#file) return false
    const lines = [
      "# Netscape HTTP Cookie File",
      "# Kept by magpie's overleaf plugin — the session in here is a password.",
      ...this.#cookies.map((c) =>
        [
          // Netscape writes a leading dot when the cookie covers subdomains.
          `${c.includeSubdomains ? "." : ""}${c.domain.replace(/^\./, "")}`,
          c.includeSubdomains ? "TRUE" : "FALSE",
          c.path || "/",
          c.secure ? "TRUE" : "FALSE",
          String(c.expires || 0),
          c.name,
          c.value,
        ].join("\t"),
      ),
      "",
    ]
    try {
      mkdirSync(dirname(this.#file), { recursive: true })
      const temp = `${this.#file}.${process.pid}.tmp`
      writeFileSync(temp, lines.join("\n"), { mode: 0o600 })
      renameSync(temp, this.#file)
      return true
    } catch {
      // A jar that cannot be written still works for this process; the next
      // request carries the refreshed cookie only if the server sends it again.
      return false
    }
  }
}