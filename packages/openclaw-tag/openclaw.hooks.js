// OpenClaw traffic tagger for the magpie gateway.
//
// This is an asynchronous gateway hook (package.json magpie.hooks), which
// magpie runs in Bun — so it has fs/fetch and can await I/O, unlike the
// moejs middleware (onProvider) that has none.
//
// What it does:
//   • appends one JSONL line per gateway request to a log file, carrying
//     every identity field the gateway exposes to plugins;
//   • marks each line isOpenclaw when a configured marker appears in the
//     request's session / agent / origin (identity fields only — never the
//     prompt text, which could mention the marker by coincidence).
//
// IMPORTANT — what a plugin can and cannot see:
//   The gateway hands plugins a fixed GatewayContext (origin, protocol,
//   model, stream, path, agent, session, cwd, query). It does NOT pass raw
//   HTTP headers, so a custom header like `X-Openclaw-Client: openclaw`
//   never reaches this hook. The only client-controlled fields that do are:
//     • session  ← the `X-Magpie-Session` header (or a known session header)
//     • agent    ← the User-Agent / gateway token
//     • origin   ← local / remote / gateway-key
//   So to make OpenClaw identifiable, have it send `X-Magpie-Session: openclaw`
//   (one line on the OpenClaw side). This hook then tags it.

import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, isAbsolute } from "node:path"

function expand(p) {
  if (!p) return join(homedir(), ".magpie", "openclaw-traffic", "requests.jsonl")
  if (p.startsWith("~")) return join(homedir(), p.slice(1))
  return isAbsolute(p) ? p : join(homedir(), ".magpie", "openclaw-traffic", p)
}

function markersOf(options) {
  const m = options && Array.isArray(options.markers) ? options.markers : ["openclaw"]
  return m.map((x) => String(x).toLowerCase()).filter(Boolean)
}

// isOpenclaw is true when any marker appears in an identity field. It
// deliberately ignores path and query: the query is prompt text, where any
// client could mention the marker by coincidence (the real log showed
// heartbeat prompts "[OpenClaw heartbeat poll]" matching before the
// session header was in place).
function isOpenclaw(ctx, markers) {
  const hay = [ctx.session, ctx.agent, ctx.origin]
    .filter((v) => typeof v === "string")
    .join(" ")
    .toLowerCase()
  return markers.some((m) => hay.includes(m))
}

export function onRequest(body, ctx) {
  const options = (ctx && ctx.options) || {}
  const markers = markersOf(options)
  const file = expand(options.logFile)

  const record = {
    ts: new Date().toISOString(),
    isOpenclaw: isOpenclaw(ctx || {}, markers),
    // every identity field the gateway exposes to a hook:
    origin: ctx && ctx.origin,
    agent: ctx && ctx.agent,
    session: ctx && ctx.session,
    protocol: ctx && ctx.protocol,
    model: ctx && ctx.model,
    stream: ctx && ctx.stream,
    path: ctx && ctx.path,
    cwd: ctx && ctx.cwd,
    query: ctx && ctx.query,
  }

  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify(record) + "\n")
  } catch {
    // logging must never break a request
  }

  // leave the body untouched
  return undefined
}
