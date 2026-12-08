import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { test } from "node:test"

import { LlamaCppGatePlugin } from "../index.mjs"

/* A stand-in for llama-server: /health flips to ok after `warmAfterMs`, and until then every
   completion answers exactly the way llama-server does — 503 with "Loading model". */
async function fakeLlama({ warmAfterMs = 0 } = {}) {
  const started = Date.now()
  const hits = { health: 0, completions: 0, rejected: 0 }
  const warm = () => Date.now() - started >= warmAfterMs
  const server = createServer((request, response) => {
    if (request.url === "/health") {
      hits.health += 1
      const ready = warm()
      response.writeHead(ready ? 200 : 503, { "content-type": "application/json" })
      response.end(JSON.stringify({ status: ready ? "ok" : "loading model" }))
      return
    }
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ object: "list", data: [] }))
      return
    }
    hits.completions += 1
    if (!warm()) {
      hits.rejected += 1
      response.writeHead(503, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: { code: 503, message: "Loading model", type: "unavailable_error" } }))
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')
    response.end("data: [DONE]\n\n")
  })
  server.listen({ host: "127.0.0.1", port: 0 })
  await once(server, "listening")
  const { port } = server.address()
  return {
    hits,
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((done) => server.close(done)),
  }
}

async function gateFor(url, extra = {}) {
  const plugin = await LlamaCppGatePlugin({}, { baseUrl: url, signIn: false, ...extra })
  const loader = await plugin.auth.loader(async () => null, null)
  return { plugin, loader }
}

test("a request during warm-up waits instead of failing", async () => {
  const llama = await fakeLlama({ warmAfterMs: 1200 })
  const { loader } = await gateFor(llama.url)
  try {
    const at = Date.now()
    const response = await loader.fetch(`${llama.url}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "qwen3-8b", messages: [{ role: "user", content: "hi" }] }),
    })
    const waited = Date.now() - at
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
    assert.ok(waited >= 900, `expected the gate to hold the request, it took ${waited} ms`)
    assert.ok(Number(response.headers.get("x-magpie-gate-waited-ms")) >= 900)
    assert.equal(llama.hits.rejected > 0, true, "the server should have refused a 503 while loading")
  } finally {
    await llama.close()
  }
})

test("a warm server is forwarded without waiting", async () => {
  const llama = await fakeLlama()
  const { loader } = await gateFor(llama.url)
  try {
    const response = await loader.fetch(`${llama.url}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "x", messages: [] }),
    })
    assert.equal(response.status, 200)
    assert.equal(llama.hits.rejected, 0)
  } finally {
    await llama.close()
  }
})

test("/v1-prefixed and bare paths both reach the server", async () => {
  const llama = await fakeLlama()
  const { loader } = await gateFor(llama.url)
  try {
    const body = JSON.stringify({ model: "x", messages: [] })
    assert.equal((await loader.fetch(`${llama.url}/v1/chat/completions`, { method: "POST", body })).status, 200)
    assert.equal((await loader.fetch(`${llama.url}/chat/completions`, { method: "POST", body })).status, 200)
  } finally {
    await llama.close()
  }
})

test("a genuine 503 is not swallowed once the server is warm", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end('{"status":"ok"}')
      return
    }
    response.writeHead(503, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { code: 503, message: "busy", type: "unavailable_error" } }))
  })
  server.listen({ host: "127.0.0.1", port: 0 })
  await once(server, "listening")
  const url = `http://127.0.0.1:${server.address().port}/v1`
  const { loader } = await gateFor(url, { timeoutSeconds: 2 })
  try {
    const response = await loader.fetch(`${url}/chat/completions`, { method: "POST", body: "{}" })
    assert.equal(response.status, 503)
    assert.match(await response.text(), /busy/)
  } finally {
    await new Promise((done) => server.close(done))
  }
})

test("an abort during warm-up ends the wait", async () => {
  const llama = await fakeLlama({ warmAfterMs: 60000 })
  const { loader } = await gateFor(llama.url, { timeoutSeconds: 30 })
  try {
    const controller = new AbortController()
    const pending = loader.fetch(`${llama.url}/chat/completions`, {
      method: "POST",
      body: "{}",
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 600)
    const response = await pending
    /* Aborted mid-wait: the gate stops waiting and hands back the last 503 rather than hanging. */
    assert.equal(response.status, 503)
  } finally {
    await llama.close()
  }
})

test("config declares the provider with the typed models", async () => {
  const { plugin } = await gateFor("http://127.0.0.1:8080/v1", {
    models: [{ id: "qwen3-8b", name: "Qwen3 8B", limit: { context: 32768, output: 4096 } }],
  })
  const config = {}
  await plugin.config(config)
  const provider = config.provider["llamacpp-gate"]
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.equal(provider.api, "http://127.0.0.1:8080/v1")
  assert.deepEqual(Object.keys(provider.models), ["qwen3-8b"])
  assert.equal(provider.models["qwen3-8b"].limit.context, 32768)
  assert.equal(provider.models["qwen3-8b"].limit.output, 4096)
})

test("a missing baseUrl fails loudly at load time", async () => {
  await assert.rejects(() => LlamaCppGatePlugin({}, { signIn: false }), /set "baseUrl"/)
})
