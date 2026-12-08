import assert from "node:assert/strict"
import { test } from "node:test"

import { onProvider } from "../max-output.middleware.js"

const friday = (options, model = "glm-5.3-flash") => ({
  protocol: "responses",
  model: "friday/" + model,
  provider: { id: "friday", name: "friday-personal", model },
  options,
})

const ask = (extra = {}) => ({ model: "friday/glm-5.3-flash", input: "hi", ...extra })

test("fills a missing max_output_tokens with 8192 by default", () => {
  const out = onProvider(ask(), friday())
  assert.equal(out.max_output_tokens, 8192)
})

test("leaves a client's own max_output_tokens alone, however small", () => {
  const small = ask({ max_output_tokens: 256 })
  assert.equal(onProvider(small, friday()), undefined)
  assert.equal(small.max_output_tokens, 256)

  const large = ask({ max_output_tokens: 16384 })
  assert.equal(onProvider(large, friday()), undefined)
  assert.equal(large.max_output_tokens, 16384)
})

test("fills a limit of 0 or null", () => {
  assert.equal(onProvider(ask({ max_output_tokens: 0 }), friday()).max_output_tokens, 8192)
  assert.equal(onProvider(ask({ max_output_tokens: null }), friday()).max_output_tokens, 8192)
})

test("does nothing outside a Responses request", () => {
  const chat = friday()
  chat.protocol = "chat"
  assert.equal(onProvider(ask(), chat), undefined)
  const anthropic = friday()
  anthropic.protocol = "anthropic"
  assert.equal(onProvider(ask(), anthropic), undefined)
})

test("does nothing for a provider it isn't configured for", () => {
  const other = friday()
  other.provider = { id: "aiping", name: "aiping", model: "DeepSeek-V4-Flash-0731" }
  assert.equal(onProvider(ask(), other), undefined)
})

test("does nothing when the provider is unknown", () => {
  const ctx = friday()
  ctx.provider = { model: "glm-5.3-flash" }
  assert.equal(onProvider(ask(), ctx), undefined)
})

test("providers names the vendors it serves", () => {
  assert.equal(onProvider(ask(), friday({ providers: ["friday"] })).max_output_tokens, 8192)
  assert.equal(onProvider(ask(), friday({ providers: [] })), undefined)
  assert.equal(onProvider(ask(), friday({ providers: ["aiping"] })), undefined)
})

test("maxOutputTokens sets the limit", () => {
  assert.equal(onProvider(ask(), friday({ maxOutputTokens: 16384 })).max_output_tokens, 16384)
  assert.equal(onProvider(ask(), friday({ maxOutputTokens: "big" })).max_output_tokens, 8192)
  assert.equal(onProvider(ask(), friday({ maxOutputTokens: -1 })).max_output_tokens, 8192)
})

test("limits names a limit per provider/model, or per model", () => {
  const byFull = { limits: { "friday/glm-5.3-flash": 4096 } }
  assert.equal(onProvider(ask(), friday(byFull)).max_output_tokens, 4096)

  const byModel = { limits: { "kimi-k3": 16384 } }
  assert.equal(onProvider(ask(), friday(byModel, "kimi-k3")).max_output_tokens, 16384)

  const both = { limits: { "friday/kimi-k3": 32768, "kimi-k3": 16384 } }
  assert.equal(onProvider(ask(), friday(both, "kimi-k3")).max_output_tokens, 32768)
})

test("an unknown model still gets the default", () => {
  assert.equal(onProvider(ask(), friday(undefined, "glm-5.4")).max_output_tokens, 8192)
})

test("a body that isn't an object is left alone", () => {
  assert.equal(onProvider(null, friday()), undefined)
  assert.equal(onProvider("hi", friday()), undefined)
})
