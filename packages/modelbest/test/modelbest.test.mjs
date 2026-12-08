import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "node:test"

import { _internal as m, ModelBestPlugin } from "../index.mjs"

const JWT = (payload) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`

const saved = { fetch: globalThis.fetch, env: { ...process.env } }

function restore() {
  globalThis.fetch = saved.fetch
  for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k]
  Object.assign(process.env, saved.env)
}

afterEach(restore)

function mockFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  return calls
}

function sseResponse(text, status = 200) {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(text))
      c.close()
    },
  })
  return new Response(stream, { status, headers: { "content-type": "text/event-stream" } })
}

// ---- console token -----------------------------------------------------------

test("apiBase takes a pasted endpoint back to the root", () => {
  process.env.MODELBEST_API_BASE = "https://api.modelbest.cn/v1/chat/completions"
  assert.equal(m.v1(), "https://api.modelbest.cn/v1")
  process.env.MODELBEST_API_BASE = "https://api.modelbest.cn/v1/models"
  assert.equal(m.v1(), "https://api.modelbest.cn/v1")
  process.env.MODELBEST_API_BASE = "https://api.modelbest.cn/v1/"
  assert.equal(m.v1(), "https://api.modelbest.cn/v1")
  delete process.env.MODELBEST_API_BASE
  assert.equal(m.v1(), "https://api.modelbest.cn/v1")
})

test("normalizeConsoleToken takes the shapes users paste", () => {
  const jwt = JWT({ email: "a@b.c", exp: 9999999999 })
  assert.equal(m.normalizeConsoleToken(`Bearer ${jwt}`), jwt)
  assert.equal(m.normalizeConsoleToken(`"${jwt}"`), jwt)
  assert.equal(m.normalizeConsoleToken(JSON.stringify({ map_token: jwt })), jwt)
  assert.equal(m.normalizeConsoleToken(`map_token=${jwt} &other=1`), jwt)
  assert.equal(m.normalizeConsoleToken(jwt), jwt)
  assert.equal(m.normalizeConsoleToken("  "), "")
})

test("tokenProblem tells a missing token from an expired one", () => {
  assert.match(m.tokenProblem(""), /未绑定控制台令牌/)
  const expired = JWT({ exp: Math.floor(Date.now() / 1000) - 60 })
  assert.match(m.tokenProblem(expired), /已过期/)
  const live = JWT({ exp: Math.floor(Date.now() / 1000) + 3600 })
  assert.equal(m.tokenProblem(live), "")
  // an API key is not a JWT, so it is not called expired
  assert.equal(m.tokenProblem("sk-abc"), "")
})

test("consoleTokenOf reads metadata and top-level spellings", () => {
  const jwt = JWT({ exp: 9999999999 })
  assert.equal(m.consoleTokenOf({ metadata: { consoleToken: jwt } }), jwt)
  assert.equal(m.consoleTokenOf({ metadata: { mapToken: jwt } }), jwt)
  assert.equal(m.consoleTokenOf({ consoleToken: jwt }), jwt)
  assert.equal(m.consoleTokenOf({ metadata: {} }), "")
})

// ---- balance -----------------------------------------------------------------

test("readBalance formats the console's balance and status", async () => {
  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  const jwt = JWT({ exp: 9999999999, email: "user@example.com" })
  const calls = mockFetch(async () =>
    Response.json({ code: 0, data: { balance: "1234.5", financial_status: "ARREARS", billing_enabled: true } }),
  )
  const auth = { type: "api", key: "sk-test", metadata: { consoleToken: jwt } }
  const out = await m.readBalance(async () => auth)
  assert.equal(out.plan, "ModelBest 积分")
  assert.equal(out.balance, "1,234.5 积分 · 欠费")
  assert.equal(out.user, "user@example.com")
  assert.equal(calls[0].url, "https://console.test/api/billing/account")
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${jwt}`)
})

test("readBalance marks a missing or expired console token as a lapse to sign in again", async () => {
  delete process.env.MODELBEST_CONSOLE_BASE
  const auth = { type: "api", key: "sk-test" }
  const out = await m.readBalance(async () => auth)
  assert.match(out.error, /未绑定控制台令牌/)
  // lapsed, not "kept": magpie's account row then offers Sign in again
  // instead of only a card saying the balance failed
  assert.equal(out.signIn, "expired")
  assert.match(out.error, /重新登录/)
  assert.ok(out.error.includes(m.consoleLoginUrl()))

  const expired = JWT({ exp: Math.floor(Date.now() / 1000) - 10 })
  const out2 = await m.readBalance(async () => ({ ...auth, metadata: { consoleToken: expired } }))
  assert.match(out2.error, /已过期/)
  assert.equal(out2.signIn, "expired")
  assert.ok(out2.error.includes(m.consoleLoginUrl()))
  assert.ok(out2.error.includes(m.consoleKeysUrl()))
})

test("consoleLoginUrl and consoleKeysUrl follow the console a setup points at", () => {
  delete process.env.MODELBEST_CONSOLE_BASE
  delete process.env.MODELBEST_SITE
  assert.equal(m.consoleLoginUrl(), "https://platform.modelbest.cn/console")
  assert.equal(m.consoleKeysUrl(), "https://platform.modelbest.cn/console/keys")
  process.env.MODELBEST_SITE = "gcp"
  assert.equal(m.consoleLoginUrl(), "https://platform.modelbest.ai/console")
  process.env.MODELBEST_SITE = "legacy"
  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  assert.equal(m.consoleLoginUrl(), "https://console.test/console")
  assert.equal(m.consoleKeysUrl(), "https://console.test/console/keys")
})

test("readBalance and dailyCheckin stay quiet for an account added key-only", async () => {
  const auth = { type: "api", key: "sk-test", metadata: { consoleOff: true } }
  assert.deepEqual(await m.readBalance(async () => auth), { plan: "ModelBest（仅模型）", signIn: "kept" })
  const out = await m.dailyCheckin(async () => auth)
  assert.equal(out.outcome, "ineligible")
  assert.match(out.message, /仅模型/)
})

test("readBalance reports a refused console token", async () => {
  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  mockFetch(async () => Response.json({ code: 10001, message: "登录令牌缺失或无效" }, { status: 401 }))
  const jwt = JWT({ exp: 9999999999 })
  const out = await m.readBalance(async () => ({ type: "api", key: "sk-test", metadata: { consoleToken: jwt } }))
  assert.match(out.error, /失效|拒绝/)
  assert.equal(out.signIn, "expired")
  assert.match(out.error, /Sign in again/)
  assert.ok(out.error.includes("https://console.test/console"))
})

test("a console that couldn't be read is no lapse", async () => {
  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  mockFetch(async () => Response.json({ message: "bad gateway" }, { status: 502 }))
  const out = await m.readBalance(async () => ({
    type: "api",
    key: "sk-test",
    metadata: { consoleToken: JWT({ exp: 9999999999 }) },
  }))
  // the sign-in is untouched: only the reading failed
  assert.equal(out.signIn, "kept")
  assert.match(out.error, /bad gateway|502/)
})

// ---- check-in ----------------------------------------------------------------

test("dailyCheckin says done when today is already claimed", async () => {
  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  const calls = mockFetch(async () =>
    Response.json({ code: 0, data: { daily_checkin_enabled: true, claimed_today: true, daily_checkin_points: 10 } }),
  )
  const out = await m.dailyCheckin(async () => ({ type: "api", key: "sk", metadata: { consoleToken: JWT({ exp: 9999999999 }) } }))
  assert.equal(out.outcome, "done")
  assert.equal(out.credit, 10)
  assert.equal(calls.length, 1)
})

test("dailyCheckin claims the day and reports the credit", async () => {
  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  let n = 0
  const calls = mockFetch(async () => {
    n++
    if (n === 1) {
      return Response.json({ code: 0, data: { daily_checkin_enabled: true, claimed_today: false, daily_checkin_points: 20 } })
    }
    return Response.json({ code: 0, data: { points: 20 } })
  })
  const out = await m.dailyCheckin(async () => ({ type: "api", key: "sk", metadata: { consoleToken: JWT({ exp: 9999999999 }) } }))
  assert.equal(out.outcome, "claimed")
  assert.equal(out.credit, 20)
  assert.equal(calls[1].init.method, "POST")
  assert.match(calls[1].url, /\/rewards\/daily-checkins$/)
})

test("dailyCheckin is ineligible without a console token or with check-in off", async () => {
  const off = await m.dailyCheckin(async () => ({ type: "api", key: "sk" }))
  assert.equal(off.outcome, "ineligible")
  assert.match(off.message, /未绑定控制台令牌/)

  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  mockFetch(async () => Response.json({ code: 0, data: { daily_checkin_enabled: false } }))
  const out = await m.dailyCheckin(async () => ({ type: "api", key: "sk", metadata: { consoleToken: JWT({ exp: 9999999999 }) } }))
  assert.equal(out.outcome, "ineligible")
})

test("dailyCheckin treats an already-claimed refusal as done", async () => {
  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  let n = 0
  mockFetch(async () => {
    n++
    if (n === 1) return Response.json({ code: 0, data: { daily_checkin_enabled: true, claimed_today: false } })
    return Response.json({ code: 400, message: "今日已领取" })
  })
  const out = await m.dailyCheckin(async () => ({ type: "api", key: "sk", metadata: { consoleToken: JWT({ exp: 9999999999 }) } }))
  assert.equal(out.outcome, "done")
})

test("dailyCheckin tells a captcha from other failures", async () => {
  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  mockFetch(async () => Response.json({ code: 400, message: "请完成验证码" }))
  const out = await m.dailyCheckin(async () => ({ type: "api", key: "sk", metadata: { consoleToken: JWT({ exp: 9999999999 }) } }))
  assert.equal(out.outcome, "captcha")
})

test("dailyCheckin fails with the console's reason on an expired token", async () => {
  process.env.MODELBEST_CONSOLE_BASE = "https://console.test/api"
  mockFetch(async () => Response.json({ code: 10001, message: "登录令牌缺失或无效" }, { status: 401 }))
  const out = await m.dailyCheckin(async () => ({ type: "api", key: "sk", metadata: { consoleToken: JWT({ exp: 9999999999 }) } }))
  assert.equal(out.outcome, "failed")
  assert.match(out.message, /失效|拒绝/)
})

// ---- SSE ---------------------------------------------------------------------

test("parseSSEBlock reads event and JSON data", () => {
  const ev = m.parseSSEBlock('event: speech.audio.delta\ndata: {"audio":"AAAA"}')
  assert.equal(ev.event, "speech.audio.delta")
  assert.deepEqual(ev.data, { audio: "AAAA" })
  assert.equal(m.parseSSEBlock(": comment"), null)
})

test("sseEvents reassembles events split across CRLF chunks", async () => {
  const text =
    'event: speech.audio.delta\r\ndata: {"audio":"YQ=="}\r\n\r\n' +
    'event: speech.audio.done\r\ndata: {"usage":{"audio_tokens":1}}\r\n\r\n'
  const body = new ReadableStream({
    start(c) {
      const enc = new TextEncoder()
      // split in the middle of CRLF and of a JSON value
      for (const part of ["event: speech.audio.delta\r", "\ndata: {\"audio\":\"Y", "Q==\"}\r\n\r", "\n" + text.slice(text.indexOf("event: speech.audio.done"))]) {
        c.enqueue(enc.encode(part))
      }
      c.close()
    },
  })
  const events = []
  for await (const ev of m.sseEvents(body)) events.push(ev)
  assert.equal(events.length, 2)
  assert.equal(events[0].data.audio, "YQ==")
  assert.deepEqual(events[1].data, { usage: { audio_tokens: 1 } })
})

test("speechStream concatenates Base64 audio and keeps usage", async () => {
  const a = Buffer.from([1, 2, 3]).toString("base64")
  const b = Buffer.from([4, 5]).toString("base64")
  const res = sseResponse(
    `event: speech.audio.delta\ndata: {"type":"speech.audio.delta","audio":"${a}"}\n\n` +
      `event: speech.audio.delta\ndata: {"type":"speech.audio.delta","audio":"${b}"}\n\n` +
      `event: speech.audio.done\ndata: {"type":"speech.audio.done","usage":{"audio_tokens":2}}\n\n`,
  )
  const out = await m.speechStream(res)
  assert.deepEqual([...out.audio], [1, 2, 3, 4, 5])
  assert.deepEqual(out.usage, { audio_tokens: 2 })
})

test("speechStream accepts a plain WAV response", async () => {
  const res = new Response(Buffer.from([82, 73, 70, 70]), { headers: { "content-type": "audio/wav" } })
  const out = await m.speechStream(res)
  assert.deepEqual([...out.audio], [82, 73, 70, 70])
})

test("speechStream surfaces an API error", async () => {
  const res = new Response(JSON.stringify({ error: { message: "余额不足", code: "insufficient_quota" } }), {
    status: 402,
    headers: { "content-type": "application/json" },
  })
  await assert.rejects(m.speechStream(res), /余额不足/)
})

// ---- reference audio ---------------------------------------------------------

test("wavDataUri reads a local WAV and refuses URLs and mp3", () => {
  const dir = mkdtempSync(join(tmpdir(), "modelbest-test-"))
  try {
    const wav = join(dir, "ref.wav")
    writeFileSync(wav, Buffer.from("RIFFxxxxWAVE"))
    const uri = m.wavDataUri(wav)
    assert.match(uri, /^data:audio\/wav;base64,/)
    assert.equal(Buffer.from(uri.split(",")[1], "base64").toString(), "RIFFxxxxWAVE")
    assert.throws(() => m.wavDataUri("https://example.com/a.wav"), /URL/)
    const mp3 = join(dir, "ref.mp3")
    writeFileSync(mp3, "x")
    assert.throws(() => m.wavDataUri(mp3), /WAV/)
    assert.throws(() => m.wavDataUri(join(dir, "missing.wav")), /找不到/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- model list --------------------------------------------------------------

test("modelOf and isChatModel keep chat models and drop speech/realtime", () => {
  const speech = m.modelOf({ id: "VoxCPM2", name: "VoxCPM2" })
  assert.equal(speech.speech, true)
  assert.equal(m.isChatModel(speech), false)

  const realtime = m.modelOf({ id: "MiniCPM-o-4.5-Realtime" })
  assert.equal(realtime.realtime, true)
  assert.equal(m.isChatModel(realtime), false)

  const vision = m.modelOf({ id: "MiniCPM-V-4.5", context_window: 32768 })
  assert.equal(vision.image, true)
  assert.equal(vision.context, 32768)
  assert.equal(m.isChatModel(vision), true)

  const text = m.modelOf({ id: "MiniCPM4.1-8B", max_context_length: 131072, max_output_tokens: 8192 })
  assert.equal(m.isChatModel(text), true)
  const pm = m.providerModel(text)
  assert.deepEqual(pm.limit, { context: 131072, output: 8192 })
  assert.deepEqual(pm.modalities.input, ["text"])

  const pmv = m.providerModel(vision)
  assert.deepEqual(pmv.modalities.input, ["text", "image"])
  assert.equal(pmv.attachment, true)

  assert.equal(m.isChatModel(m.modelOf({ id: "text-embedding-3" })), false)
  assert.equal(m.modelOf({ name: "" }), null)

  // a speech model's id says speech to magpie, while the vendor is asked
  // for its own id again
  assert.equal(m.speechAlias("VoxCPM2"), "VoxCPM2-tts")
  assert.equal(m.speechAlias("VoxCPM2-tts"), "VoxCPM2-tts")
  assert.equal(m.vendorSpeechModel("modelbest/VoxCPM2-tts"), "VoxCPM2")
  assert.equal(m.vendorSpeechModel("modelbest/VoxCPM2"), "VoxCPM2")
  // OpenAI's voices are not ModelBest's: only default is taken
  assert.equal(m.vendorVoice("alloy"), "default")
  assert.equal(m.vendorVoice("default"), "default")
  assert.equal(m.vendorVoice(""), "default")
})

// ---- loader fetch ------------------------------------------------------------

test("the loader's fetch hands ModelBest the bare model id", async () => {
  const h = await ModelBestPlugin({})
  const opts = await h.auth.loader(async () => ({ type: "api", key: "sk-test" }))
  const calls = mockFetch(async () => Response.json({ ok: true }))
  await opts.fetch("https://api.modelbest.cn/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "modelbest/MiniCPM-V-4.7-35B-A3B", messages: [{ role: "user", content: "hi" }], stream: false }),
  })
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.model, "MiniCPM-V-4.7-35B-A3B")
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }])
  assert.equal(body.stream, false)

  await opts.fetch("https://api.modelbest.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "MiniCPM5-2B", messages: [] }),
  })
  assert.equal(JSON.parse(calls[1].init.body).model, "MiniCPM5-2B")
})

test("the loader's speech path joins ModelBest's SSE into one WAV", async () => {
  const h = await ModelBestPlugin({})
  const opts = await h.auth.loader(async () => ({ type: "api", key: "sk-test" }))
  const a = Buffer.from("RIFF-one")
  const b = Buffer.from("-two")
  const calls = mockFetch(async () =>
    sseResponse(
      `event: speech.audio.delta\ndata: {"type":"speech.audio.delta","audio":"${a.toString("base64")}"}\n\n` +
        `event: speech.audio.delta\ndata: {"type":"speech.audio.delta","audio":"${b.toString("base64")}"}\n\n` +
        `event: speech.audio.done\ndata: {"type":"speech.audio.done","usage":{"input_tokens":2,"output_tokens":3}}\n\n`,
    ),
  )
  const res = await opts.fetch("https://api.modelbest.cn/v1/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "modelbest/VoxCPM2-tts", input: "你好", voice: "alloy" }),
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "audio/wav")
  assert.equal(Buffer.from(await res.arrayBuffer()).toString(), "RIFF-one-two")
  assert.match(res.headers.get("x-modelbest-usage") ?? "", /"output_tokens":3/)
  const sent = JSON.parse(calls[0].init.body)
  assert.deepEqual(sent, { model: "VoxCPM2", input: "你好", voice: "default", response_format: "wav" })
})

test("the loader's speech path passes an SSE answer through when asked", async () => {
  const h = await ModelBestPlugin({})
  const opts = await h.auth.loader(async () => ({ type: "api", key: "sk-test" }))
  const body = `event: speech.audio.delta\ndata: {"audio":"AAAA"}\n\n`
  mockFetch(async () => sseResponse(body))
  const res = await opts.fetch("https://api.modelbest.cn/v1/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "VoxCPM2", input: "hi", stream_format: "sse" }),
  })
  assert.equal(res.headers.get("content-type"), "text/event-stream")
  assert.equal(await res.text(), body)
})

// ---- provider models ---------------------------------------------------------
test("provider.models reads the live /v1/models shape", async () => {
  process.env.MODELBEST_API_BASE = "https://api.modelbest.cn"
  process.env.MAGPIE_ADDR = "127.0.0.1:3425"
  const calls = mockFetch(async () =>
    Response.json({
      data: [
        { id: "MiniCPM-V-4.5", display_name: "MiniCPM-V-4.5", context_window: 40000, max_output_tokens: 0, capabilities: { vision: true, input_text: true, input_image: true } },
        { id: "MiniCPM5-2B", display_name: "MiniCPM5-2B", context_window: 128000, max_output_tokens: 0, capabilities: { input_text: true } },
        { id: "MiniCPM-o-4.5-Realtime", capabilities: { realtime_dialog: true } },
        { id: "VoxCPM2", capabilities: { speech_synthesis: true } },
      ],
    }),
  )
  const h = await ModelBestPlugin({})
  const models = await h.provider.models({ models: {} }, { auth: { type: "api", key: "sk-live-shape" } })
  assert.deepEqual(Object.keys(models).sort(), [
    "MiniCPM-V-4.5",
    "MiniCPM-o-4.5-Realtime",
    "MiniCPM5-2B",
    "VoxCPM2-tts",
  ])
  assert.equal(models["MiniCPM-V-4.5"].modalities.input.includes("image"), true)
  // the TTS model is listed as what it gives: audio, not a chat model,
  // under an id magpie reads as a speech model; its name stays VoxCPM2
  assert.deepEqual(models["VoxCPM2-tts"].modalities, { input: ["text"], output: ["audio"] })
  assert.equal(models["VoxCPM2-tts"].name, "VoxCPM2")
  assert.equal(models["VoxCPM2-tts"].tool_call, false)
  // the realtime model is the other audio model ModelBest lists
  assert.deepEqual(models["MiniCPM-o-4.5-Realtime"].modalities.input, ["text", "image", "audio"])
  assert.equal(models["MiniCPM-o-4.5-Realtime"].tool_call, false)
  assert.equal(calls[0].url, "https://api.modelbest.cn/v1/models")
  assert.equal(calls[0].init.headers.get("Authorization"), "Bearer sk-live-shape")
})

test("provider.models leaves the TTS model out for OpenCode", async () => {
  process.env.MODELBEST_API_BASE = "https://api.modelbest.cn"
  delete process.env.MAGPIE_ADDR
  delete process.env.MAGPIE_CONFIG_DIR
  mockFetch(async () =>
    Response.json({
      data: [
        { id: "MiniCPM5-2B", capabilities: { input_text: true } },
        { id: "VoxCPM2", capabilities: { speech_synthesis: true } },
      ],
    }),
  )
  const h = await ModelBestPlugin({})
  const models = await h.provider.models({ models: {} }, { auth: { type: "api", key: "sk-open-code" } })
  assert.deepEqual(Object.keys(models), ["MiniCPM5-2B"])
})

// ---- plugin-auth.json --------------------------------------------------------

test("apiKeyFromStore reads the first ModelBest API key", () => {
  const dir = mkdtempSync(join(tmpdir(), "modelbest-auth-"))
  try {
    writeFileSync(
      join(dir, "plugin-auth.json"),
      JSON.stringify({
        other: { type: "api", key: "sk-other" },
        "modelbest#z": { type: "api", key: "sk-second" },
        modelbest: { type: "api", key: "sk-first", metadata: { consoleToken: "t" } },
      }),
    )
    assert.equal(m.apiKeyFromStore({ directory: dir }), "sk-first")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("apiKeyFromStore skips a store that is missing or unreadable", () => {
  const home = mkdtempSync(join(tmpdir(), "modelbest-home-"))
  const before = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, MAGPIE_CONFIG_DIR: process.env.MAGPIE_CONFIG_DIR }
  process.env.HOME = home
  delete process.env.XDG_CONFIG_HOME
  delete process.env.MAGPIE_CONFIG_DIR
  try {
    assert.equal(m.apiKeyFromStore({ directory: join(tmpdir(), "does-not-exist-modelbest") }), "")
  } finally {
    Object.assign(process.env, before)
    rmSync(home, { recursive: true, force: true })
  }
})

// A token-only "Sign in again" leaves magpie's API-key field empty; returning
// the one saved key from authorize() is what keeps the account instead of
// failing with "…'s sign-in gave no key".
test("singleStoredApiKey reuses the one saved key so a token-only re-sign-in is accepted", async () => {
  const home = mkdtempSync(join(tmpdir(), "modelbest-home-"))
  const before = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, MAGPIE_CONFIG_DIR: process.env.MAGPIE_CONFIG_DIR }
  process.env.HOME = home
  delete process.env.XDG_CONFIG_HOME
  delete process.env.MAGPIE_CONFIG_DIR
  const store = join(home, ".config", "magpie", "plugin-auth.json")
  try {
    mkdirSync(join(home, ".config", "magpie"), { recursive: true })
    writeFileSync(store, JSON.stringify({ modelbest: { type: "api", key: "sk-saved", metadata: { consoleToken: "old" } } }))
    assert.equal(m.singleStoredApiKey(), "sk-saved")

    const p = await ModelBestPlugin({})
    const r = await p.auth.methods[0].authorize({ consoleToken: "new-token" })
    assert.equal(r.type, "success")
    assert.equal(r.key, "sk-saved")
    assert.deepEqual(r.metadata, { consoleToken: "new-token" })

    const rk = await p.auth.methods[1].authorize()
    assert.equal(rk.key, "sk-saved")

    // two saved keys are ambiguous: no fallback, the panel's own field decides
    writeFileSync(store, JSON.stringify({ modelbest: { type: "api", key: "sk-a" }, "modelbest#b": { type: "api", key: "sk-b" } }))
    assert.equal(m.singleStoredApiKey(), "")
    const rb = await p.auth.methods[0].authorize({ consoleToken: "t" })
    assert.equal(Object.prototype.hasOwnProperty.call(rb, "key"), false)
  } finally {
    Object.assign(process.env, before)
    rmSync(home, { recursive: true, force: true })
  }
})

// ---- synthesize --------------------------------------------------------------

test("synthesize posts VoxCPM's request, joins the audio and writes the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "modelbest-speech-"))
  const output = join(dir, "out.wav")
  const audio = Buffer.from("RIFFfakeWAVE")
  process.env.MODELBEST_API_KEY = "sk-test"
  const calls = mockFetch(async () =>
    sseResponse(
      `event: speech.audio.delta\ndata: {"type":"speech.audio.delta","audio":"${audio.toString("base64")}"}\n\n` +
        `event: speech.audio.done\ndata: {"type":"speech.audio.done","usage":{"audio_tokens":7}}\n\n`,
    ),
  )
  try {
    const out = await m.synthesize({ text: "你好", voice: "default", cfg_value: 2, output }, { directory: dir })
    assert.equal(out.file, output)
    assert.equal(out.bytes, audio.length)
    assert.equal(out.usage.audio_tokens, 7)
    assert.equal(readFileSync(output).toString(), audio.toString())
    assert.match(calls[0].url, /\/v1\/audio\/speech$/)
    const body = JSON.parse(calls[0].init.body)
    assert.deepEqual(body, { model: "VoxCPM2", input: "你好", voice: "default", response_format: "wav", cfg_value: 2 })
    assert.equal(calls[0].init.headers.Authorization, "Bearer sk-test")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("synthesize falls back to the account's own speech model when the default is unknown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "modelbest-speech-"))
  const output = join(dir, "out.wav")
  const audio = Buffer.from("RIFFaltWAVE")
  process.env.MODELBEST_API_KEY = "sk-fallback"
  let posts = 0
  const calls = mockFetch(async (url, init) => {
    if (url.endsWith("/v1/models")) {
      return Response.json({ data: [{ id: "VoxCPM-Alt", name: "VoxCPM Alt" }] })
    }
    posts++
    if (posts === 1) return Response.json({ error: { message: "model not found" } }, { status: 404 })
    return sseResponse(
      `event: speech.audio.delta\ndata: {"type":"speech.audio.delta","audio":"${audio.toString("base64")}"}\n\n` +
        `event: speech.audio.done\ndata: {"type":"speech.audio.done","usage":{}}\n\n`,
    )
  })
  try {
    const out = await m.synthesize({ text: "你好", output }, { directory: dir })
    assert.equal(out.model, "VoxCPM-Alt")
    assert.equal(readFileSync(output).toString(), audio.toString())
    const bodies = calls.filter((c) => c.url.endsWith("/v1/audio/speech")).map((c) => JSON.parse(c.init.body).model)
    assert.deepEqual(bodies, ["VoxCPM2", "VoxCPM-Alt"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("synthesize keeps the vendor's 404 message when there is no speech model to fall back to", async () => {
  const dir = mkdtempSync(join(tmpdir(), "modelbest-speech-"))
  process.env.MODELBEST_API_KEY = "sk-no-alt"
  // the list offers only the model that just failed, so nothing is retried:
  // the failing response must still reach speechStream unread
  mockFetch(async (url) => {
    if (url.endsWith("/v1/models")) {
      return Response.json({ data: [{ id: "VoxCPM2", capabilities: { speech_synthesis: true } }] })
    }
    return Response.json({ error: { message: "无法根据 model 定位推理服务" } }, { status: 404 })
  })
  try {
    await assert.rejects(m.synthesize({ text: "你好", output: join(dir, "out.wav") }, { directory: dir }), (err) => {
      assert.match(err.message, /无法根据 model 定位推理服务/)
      return true
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("synthesize refuses empty text and a missing key", async () => {
  const home = mkdtempSync(join(tmpdir(), "modelbest-home-"))
  const before = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, MAGPIE_CONFIG_DIR: process.env.MAGPIE_CONFIG_DIR }
  process.env.HOME = home
  delete process.env.XDG_CONFIG_HOME
  delete process.env.MAGPIE_CONFIG_DIR
  process.env.MODELBEST_API_KEY = ""
  try {
    await assert.rejects(m.synthesize({ text: " " }, { directory: home }), /text 不能为空/)
    await assert.rejects(m.synthesize({ text: "hi" }, { directory: home }), /没有可用的 ModelBest API Key/)
  } finally {
    Object.assign(process.env, before)
    rmSync(home, { recursive: true, force: true })
  }
})
