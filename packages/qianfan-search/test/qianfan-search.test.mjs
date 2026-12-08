import assert from "node:assert/strict"
import { afterEach, test } from "node:test"

import { _internal as m, QianfanSearchPlugin } from "../index.mjs"

const saved = {
  fetch: globalThis.fetch,
  env: { ...process.env },
}

function restore() {
  globalThis.fetch = saved.fetch
  for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k]
  Object.assign(process.env, saved.env)
}

afterEach(restore)

function mockFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : null })
    return handler(String(url), init)
  }
  return calls
}

const ok = (data) => async () => ({
  ok: true,
  status: 200,
  json: async () => data,
})

const RESULTS = {
  search_results: [
    { index: 1, type: "web", title: "千帆 AI 搜索", url: "https://example.com/a", content: "百度智能云千帆平台的 AI 搜索服务。", publish_date: "2026-11-01 10:00" },
    { index: 2, type: "web", title: "第二条", url: "https://example.com/b", content: "" },
  ],
}

// ---- registration -------------------------------------------------------------

test("the plugin registers a search entry in the host's shape", async () => {
  const plugin = await QianfanSearchPlugin(null, {})
  const def = plugin.search["baidu-ai-search"]
  assert.equal(typeof def.execute, "function")
  assert.equal(def.name, "百度千帆 AI 搜索")
  assert.match(def.keysURL, /^https:\/\/console\.bce\.baidu\.com/)
  assert.equal(def.url, true)
})

// ---- base url -----------------------------------------------------------------

test("apiBase keeps the root and takes pasted endpoints back to it", () => {
  delete process.env.QIANFAN_API_BASE
  assert.equal(m.apiBase("", {}), "https://qianfan.baidubce.com")
  for (const pasted of [
    "https://qianfan.baidubce.com",
    "https://qianfan.baidubce.com/",
    "https://qianfan.baidubce.com/v2/ai_search",
    "https://qianfan.baidubce.com/v2/ai_search/chat/lite",
  ]) {
    assert.equal(m.apiBase(pasted, {}), "https://qianfan.baidubce.com", pasted)
  }
})

test("the entry URL wins over env, which wins over options", () => {
  process.env.QIANFAN_API_BASE = "https://env.example.com"
  assert.equal(m.apiBase("https://entry.example.com/v2/ai_search", { apiBase: "https://opt.example.com" }), "https://entry.example.com")
  assert.equal(m.apiBase("", { apiBase: "https://opt.example.com" }), "https://env.example.com")
  delete process.env.QIANFAN_API_BASE
  assert.equal(m.apiBase("", { apiBase: "https://opt.example.com" }), "https://opt.example.com")
})

// ---- key ----------------------------------------------------------------------

test("keyOf prefers the entry key over env over options", () => {
  process.env.QIANFAN_API_KEY = "bce-v3/ALTAK-env/secret"
  assert.equal(m.keyOf("bce-v3/ALTAK-entry/k", { apiKey: "bce-v3/ALTAK-opt/k" }), "bce-v3/ALTAK-entry/k")
  assert.equal(m.keyOf("", { apiKey: "bce-v3/ALTAK-opt/k" }), "bce-v3/ALTAK-env/secret")
  delete process.env.QIANFAN_API_KEY
  assert.equal(m.keyOf("", { apiKey: "bce-v3/ALTAK-opt/k" }), "bce-v3/ALTAK-opt/k")
  assert.equal(m.keyOf("", {}), "")
})

// ---- body ---------------------------------------------------------------------

test("buildBody sends the query and default web quota", () => {
  const body = m.buildBody("人工智能", undefined, {})
  assert.deepEqual(body.messages, [{ role: "user", content: "人工智能" }])
  assert.equal(body.search_source, "baidu_search")
  assert.deepEqual(body.resource_type_filter, [{ type: "web", top_k: 20 }])
})

test("buildBody clamps count into 1..50", () => {
  assert.equal(m.buildBody("q", 5, {}).resource_type_filter[0].top_k, 5)
  assert.equal(m.buildBody("q", 999, {}).resource_type_filter[0].top_k, 50)
  assert.equal(m.buildBody("q", 0, {}).resource_type_filter[0].top_k, 20)
  assert.equal(m.buildBody("q", -3, {}).resource_type_filter[0].top_k, 20)
})

test("buildBody applies options: source, site, block, recency, safe search", () => {
  const body = m.buildBody("q", 10, {
    searchSource: "baidu_search_v2",
    site: [" baike.baidu.com ", ""],
    block: "tieba.baidu.com",
    recency: "YEAR",
    safeSearch: true,
  })
  assert.equal(body.search_source, "baidu_search_v2")
  assert.deepEqual(body.search_filter, { match: { site: ["baike.baidu.com"] } })
  assert.deepEqual(body.block_websites, ["tieba.baidu.com"])
  assert.equal(body.search_recency_filter, "year")
  assert.equal(body.safe_search, true)
})

test("buildBody drops an unknown recency and empty filters", () => {
  const body = m.buildBody("q", 10, { recency: "today", site: [" ", ""] })
  assert.equal("search_recency_filter" in body, false)
  assert.equal("search_filter" in body, false)
})

test("endpointOf picks lite and chat from options", () => {
  assert.equal(m.endpointOf({}), "/v2/ai_search")
  assert.equal(m.endpointOf({ edition: "lite" }), "/v2/ai_search/lite")
  assert.equal(m.endpointOf({ answer: true }), "/v2/ai_search/chat")
  assert.equal(m.endpointOf({ edition: "lite", answer: true }), "/v2/ai_search/chat/lite")
  assert.equal(m.endpointOf({ edition: "bogus" }), "/v2/ai_search")
})

// ---- execute ------------------------------------------------------------------

test("execute posts with a Bearer key and returns host-shaped results", async () => {
  process.env.QIANFAN_API_KEY = "bce-v3/ALTAK-x/y"
  const calls = mockFetch(ok(RESULTS))
  const plugin = await QianfanSearchPlugin(null, {})
  const out = await plugin.search["baidu-ai-search"].execute(
    { query: "千帆", count: 5, key: "", url: "" },
    {},
  )
  assert.equal(calls[0].url, "https://qianfan.baidubce.com/v2/ai_search")
  assert.equal(calls[0].init.method, "POST")
  assert.equal(calls[0].init.headers.Authorization, "Bearer bce-v3/ALTAK-x/y")
  assert.equal(calls[0].body.resource_type_filter[0].top_k, 5)
  assert.equal(out.results.length, 2)
  assert.deepEqual(out.results[0], {
    title: "千帆 AI 搜索",
    url: "https://example.com/a",
    text: "百度智能云千帆平台的 AI 搜索服务。",
    age: "2026-11-01 10:00",
  })
  assert.deepEqual(out.results[1], { title: "第二条", url: "https://example.com/b", text: "", age: "" })
})

test("the entry key and URL reach the request", async () => {
  const calls = mockFetch(ok(RESULTS))
  const plugin = await QianfanSearchPlugin(null, {})
  await plugin.search["baidu-ai-search"].execute(
    { query: "q", key: "entry-key", url: "https://proxy.example.com/v2/ai_search/chat" },
    {},
  )
  assert.equal(calls[0].url, "https://proxy.example.com/v2/ai_search")
  assert.equal(calls[0].init.headers.Authorization, "Bearer entry-key")
})

test("execute without any key throws a setup hint", async () => {
  delete process.env.QIANFAN_API_KEY
  mockFetch(ok(RESULTS))
  const plugin = await QianfanSearchPlugin(null, {})
  await assert.rejects(
    plugin.search["baidu-ai-search"].execute({ query: "q", key: "", url: "" }, {}),
    /缺少千帆 API Key/,
  )
})

test("a 401 carries a status so the host surfaces it as a failed search", async () => {
  process.env.QIANFAN_API_KEY = "bad"
  mockFetch(async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error_code: "IAM认证失败", error_msg: "IAM认证失败" }),
  }))
  const plugin = await QianfanSearchPlugin(null, {})
  await assert.rejects(plugin.search["baidu-ai-search"].execute({ query: "q", key: "", url: "" }, {}), (e) => {
    assert.equal(e.status, 401)
    assert.match(e.message, /apikey\/list/)
    return true
  })
})

test("a non-JSON error still reports the status", async () => {
  process.env.QIANFAN_API_KEY = "k"
  mockFetch(async () => ({ ok: false, status: 500, json: async () => { throw new Error("not json") } }))
  const plugin = await QianfanSearchPlugin(null, {})
  await assert.rejects(plugin.search["baidu-ai-search"].execute({ query: "q", key: "", url: "" }, {}), /500/)
})

test("answer mode puts the referenced answer first", async () => {
  process.env.QIANFAN_API_KEY = "k"
  const calls = mockFetch(ok({ ...RESULTS, referenced_answer: "千帆是百度的大模型平台。" }))
  const plugin = await QianfanSearchPlugin(null, { answer: true })
  const out = await plugin.search["baidu-ai-search"].execute({ query: "千帆", key: "", url: "" }, {})
  assert.equal(calls[0].url, "https://qianfan.baidubce.com/v2/ai_search/chat")
  assert.equal(out.results[0].title, "千帆参考答案")
  assert.equal(out.results[0].text, "千帆是百度的大模型平台。")
  assert.equal(out.results.length, 3)
})

// ---- mapping ------------------------------------------------------------------

test("toPage clips long snippets and keeps a bare url as title fallback", () => {
  const p = m.toPage({ url: "https://example.com/x", content: "a".repeat(5000) })
  assert.equal(p.title, "https://example.com/x")
  assert.ok(p.text.length <= 4001)
  assert.ok(p.text.endsWith("…"))
})
