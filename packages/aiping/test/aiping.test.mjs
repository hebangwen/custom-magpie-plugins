import assert from "node:assert/strict"
import { afterEach, test } from "node:test"

import { _internal as m, AipingPlugin } from "../index.mjs"

const saved = { fetch: globalThis.fetch, apiBase: process.env.AIPING_API_BASE }

function restore() {
  globalThis.fetch = saved.fetch
  m.resetModelsCache()
  if (saved.apiBase === undefined) delete process.env.AIPING_API_BASE
  else process.env.AIPING_API_BASE = saved.apiBase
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

const auth = () => async () => ({ type: "api", key: "QC-test" })

// ---- endpoint ----------------------------------------------------------------

test("apiBase keeps the v1 root and takes a pasted endpoint back to it", () => {
  delete process.env.AIPING_API_BASE
  assert.equal(m.apiBase(), "https://aiping.cn/api/v1")
  for (const pasted of [
    "https://aiping.cn/api/v1/",
    "https://aiping.cn/api/v1/models",
    "https://aiping.cn/api/v1/chat/completions",
    "https://aiping.cn/api/v1/user/remain/points",
    "https://aiping.cn/api/v1/models?model_type=llm",
  ]) {
    process.env.AIPING_API_BASE = pasted
    assert.equal(m.apiBase(), "https://aiping.cn/api/v1", pasted)
  }
  process.env.AIPING_API_BASE = "  https://relay.example.com/v1  "
  assert.equal(m.apiBase(), "https://relay.example.com/v1")
})

// ---- models ------------------------------------------------------------------

const rows = [
  { id: "DeepSeek-V3", model_type: "llm", context_length_range: [65536, 131072] },
  { id: "GLM-4.5V", model_type: "vlm", context_length_range: [65536, 131072] },
  { id: "text-embedding-3", model_type: "embedding", context_length_range: [8192, 8192] },
  { id: "Kolors", model_type: "text2image", context_length_range: [0, 0] },
  { id: "Wan2.5", model_type: "text2video,image2video", context_length_range: [0, 0] },
  { id: "bge-reranker", model_type: "reranker", context_length_range: [8192, 8192] },
]

test("isTextModel keeps chat and vision models only", () => {
  assert.deepEqual(rows.filter(m.isTextModel).map((r) => r.id), ["DeepSeek-V3", "GLM-4.5V"])
  // a withdrawn model is left out even though it is a chat model
  assert.equal(m.isTextModel({ id: "gone", model_type: "llm", status: false }), false)
})

test("providerModel takes the widest context and marks vision models", () => {
  const text = m.providerModel(rows[0])
  assert.equal(text.name, "DeepSeek-V3")
  assert.equal(text.limit.context, 131072)
  assert.equal(text.attachment, undefined)
  assert.deepEqual(text.modalities.input, ["text"])

  const vision = m.providerModel(rows[1])
  assert.equal(vision.attachment, true)
  assert.deepEqual(vision.modalities.input, ["text", "image"])
  assert.equal(vision.tool_call, true)
})

test("provider models come from AI Ping's list, without a key", async () => {
  delete process.env.AIPING_API_BASE
  const calls = mockFetch(async () => Response.json({ object: "list", data: rows }))
  const plugin = await AipingPlugin()
  const models = await plugin.provider.models()
  assert.deepEqual(Object.keys(models).sort(), ["DeepSeek-V3", "GLM-4.5V"])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://aiping.cn/api/v1/models")
})

test("an unreadable list leaves the models magpie had", async () => {
  const kept = { "DeepSeek-V3": { id: "DeepSeek-V3", name: "DeepSeek-V3" } }
  mockFetch(async () => new Response("boom", { status: 500 }))
  const plugin = await AipingPlugin()
  assert.equal(await plugin.provider.models({ models: kept }), kept)
})

// ---- config ------------------------------------------------------------------

test("config declares the provider with a starter model list", async () => {
  delete process.env.AIPING_API_BASE
  const plugin = await AipingPlugin()
  const config = {}
  await plugin.config(config)
  const p = config.provider.aiping
  assert.equal(p.name, "AI Ping")
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
  assert.equal(p.api, "https://aiping.cn/api/v1")
  assert.ok(p.models["DeepSeek-V3"])
  assert.equal(p.models["GLM-4.5V"].attachment, true)

  // a model list already in magpie's settings is kept as it is: the
  // starter list never puts back a model the user removed
  const configured = { provider: { aiping: { models: { "Qwen3-32B": { id: "Qwen3-32B", name: "Qwen3-32B" } } } } }
  await plugin.config(configured)
  assert.deepEqual(Object.keys(configured.provider.aiping.models), ["Qwen3-32B"])
})

// ---- usage -------------------------------------------------------------------

test("usage tells the balance apart into granted and topped up", async () => {
  delete process.env.AIPING_API_BASE
  const calls = mockFetch(async () =>
    Response.json({ code: 0, msg: "OK", data: { gift_remain: 10.5, recharge_remain: 89.5, total_remain: 100 } }),
  )
  const plugin = await AipingPlugin()
  const out = await plugin.auth.usage(auth())
  assert.equal(out.balance, "¥100.00（赠送 10.50 · 充值 89.50）")
  assert.equal(out.plan, "AI Ping 按量计费")
  assert.equal(out.signIn, "kept")
  assert.equal(calls[0].url, "https://aiping.cn/api/v1/user/remain/points")
  assert.equal(calls[0].init.headers.authorization, "Bearer QC-test")
})

test("a spent wallet says so", async () => {
  mockFetch(async () =>
    Response.json({ code: 0, data: { gift_remain: 0, recharge_remain: 0, total_remain: 0 } }),
  )
  const out = await m.readBalance(auth())
  assert.match(out.balance, /^¥0\.00（余额已用尽/)
})

test("a granted-only wallet keeps the split short", async () => {
  mockFetch(async () => Response.json({ code: 0, data: { gift_remain: 10.5, recharge_remain: 0, total_remain: 10.5 } }))
  const out = await m.readBalance(auth())
  assert.equal(out.balance, "¥10.50（赠送 10.50）")
})

test("total falls back to the two parts when the platform omits it", async () => {
  mockFetch(async () => Response.json({ code: 0, data: { gift_remain: 1.25, recharge_remain: 3.75 } }))
  const out = await m.readBalance(auth())
  assert.equal(out.balance, "¥5.00（赠送 1.25 · 充值 3.75）")
})

test("a refused key asks for a new one, at the page it is made on", async () => {
  mockFetch(async () => Response.json({ code: 401, msg: "apikey not found", data: null }, { status: 401 }))
  const out = await m.readBalance(auth())
  assert.equal(out.signIn, "expired")
  assert.match(out.error, /401/)
  // the way back is in the account's own words: the login page, the keys
  // page, and Sign in again — not "add the account again"
  assert.match(out.error, /重新登录/)
  assert.match(out.error, /Sign in again/)
  assert.ok(out.error.includes(m.loginUrl()))
  assert.ok(out.error.includes(m.keysUrl()))
  assert.equal(m.loginUrl(), "https://aiping.cn/login")
  assert.equal(m.keysUrl(), "https://aiping.cn/user/apikey")
})

test("a relay of one's own keeps its own console in those words", () => {
  process.env.AIPING_API_BASE = "https://relay.example.com/v1"
  assert.equal(m.loginUrl(), "https://relay.example.com/login")
  assert.equal(m.keysUrl(), "https://relay.example.com/user/apikey")
})

test("an unauthenticated account says so rather than calling out", async () => {
  const calls = mockFetch(async () => Response.json({}))
  const out = await m.readBalance(async () => ({}))
  assert.match(out.error, /^未登录 AI Ping/)
  assert.match(out.error, /重新登录/)
  assert.equal(out.signIn, "expired")
  assert.equal(calls.length, 0)
})

test("a business error is shown in the platform's words", async () => {
  mockFetch(async () => Response.json({ code: 40001, msg: "apikey 已过期", data: null }))
  const out = await m.readBalance(auth())
  assert.equal(out.error, "apikey 已过期")
  assert.equal(out.signIn, "kept")
})

test("an unauthorized code in a 200 answer still asks for a new key", async () => {
  mockFetch(async () => Response.json({ code: 401, msg: "unauthorized", data: null }))
  const out = await m.readBalance(auth())
  assert.equal(out.signIn, "expired")
})

test("amounts at the top level are read as well", async () => {
  mockFetch(async () => Response.json({ gift_remain: 2, recharge_remain: 0, total_remain: 2 }))
  const out = await m.readBalance(auth())
  assert.equal(out.balance, "¥2.00（赠送 2.00）")
})

// ---- loader ------------------------------------------------------------------

test("loader strips the provider prefix magpie adds to a model id", async () => {
  delete process.env.AIPING_API_BASE
  const calls = mockFetch(async () => Response.json({ ok: true }))
  const plugin = await AipingPlugin()
  const hook = await plugin.auth.loader()
  assert.equal(hook.baseURL, "https://aiping.cn/api/v1")

  const body = JSON.stringify({ model: "aiping/DeepSeek-V3", messages: [] })
  await hook.fetch("https://aiping.cn/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  })
  assert.equal(JSON.parse(calls[0].init.body).model, "DeepSeek-V3")

  // a body that isn't JSON, or a model without the prefix, goes as it came
  await hook.fetch("https://aiping.cn/api/v1/chat/completions", { body: "not json" })
  assert.equal(calls[1].init.body, "not json")
  await hook.fetch("https://aiping.cn/api/v1/chat/completions", {
    body: JSON.stringify({ model: "Qwen3-32B" }),
  })
  assert.equal(JSON.parse(calls[2].init.body).model, "Qwen3-32B")
})
