import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { XiaohongshuPlugin, _internal } from "../index.mjs"

test("tools.json is a list of named tools with a schema", () => {
  const listed = JSON.parse(readFileSync(new URL("../tools.json", import.meta.url), "utf8"))
  assert.ok(Array.isArray(listed) && listed.length > 0)
  for (const t of listed) {
    assert.match(t.name, /^[A-Za-z0-9_-]{1,48}$/, `${t.name} is not a tool name an MCP client takes`)
    assert.equal(typeof t.description, "string")
    assert.equal(t.inputSchema?.type, "object")
  }
  const names = listed.map((t) => t.name)
  assert.equal(new Set(names).size, names.length, "a tool name is listed twice")
})

test("the plugin offers every listed tool, each with execute", async () => {
  const plugin = await XiaohongshuPlugin()
  const listed = _internal.TOOLS.map((t) => t.name).sort()
  assert.deepEqual(Object.keys(plugin.tool).sort(), listed)
  for (const t of Object.values(plugin.tool)) {
    assert.equal(typeof t.execute, "function")
    assert.equal(typeof t.args, "object")
    assert.ok(t.description)
  }
})

test("magpie's name for each tool is <plugin>_<tool>, within 64 characters", async () => {
  const plugin = await XiaohongshuPlugin()
  for (const name of Object.keys(plugin.tool)) {
    const named = `xiaohongshu_${name}`
    assert.ok(named.length <= 64, `${named} is longer than an MCP client takes`)
  }
})

test("an SSE body yields every JSON answer in order", () => {
  const body = ['event: message', 'data: {"jsonrpc":"2.0","id":1,"result":{"a":1}}', "", 'data: {"jsonrpc":"2.0","id":2', 'data: ,"result":{"b":2}}', "", "data: [DONE]", ""].join("\n")
  assert.deepEqual(_internal.ssePayload(body), [
    { jsonrpc: "2.0", id: 1, result: { a: 1 } },
    { jsonrpc: "2.0", id: 2, result: { b: 2 } },
  ])
})

test("an answer is its text blocks, an image as the file it went to", () => {
  const small = Buffer.from("tiny").toString("base64")
  assert.equal(_internal.said({ content: [{ type: "text", text: "已登录" }] }), "已登录")
  assert.equal(_internal.said({ content: [{ type: "image", mimeType: "image/png", data: small }] }), `[图片 0 KB，内联 base64：${small}]`)
  const big = Buffer.alloc(8192, 1).toString("base64")
  const out = _internal.said({ content: [{ type: "image", mimeType: "image/png", data: big }] })
  assert.match(out, /^\[图片 8 KB，已写入 .+\.png\]$/)
})

test("the endpoint follows XIAOHONGSHU_MCP_URL", () => {
  const was = process.env.XIAOHONGSHU_MCP_URL
  try {
    delete process.env.XIAOHONGSHU_MCP_URL
    assert.equal(_internal.endpoint(), "http://127.0.0.1:18060/mcp")
    process.env.XIAOHONGSHU_MCP_URL = "http://127.0.0.1:9999/mcp"
    assert.equal(_internal.endpoint(), "http://127.0.0.1:9999/mcp")
  } finally {
    if (was === undefined) delete process.env.XIAOHONGSHU_MCP_URL
    else process.env.XIAOHONGSHU_MCP_URL = was
  }
})

// ---- starting the service when nothing is listening --------------------------

function refusedError() {
  return Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:18060"), { code: "ECONNREFUSED" }),
  })
}

test("refused tells a closed port from a slow one, so only a closed port starts a server", () => {
  assert.equal(_internal.refused(refusedError()), true)
  const wrapped = Object.assign(new TypeError("fetch failed"), {
    cause: new AggregateError([Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })], "all"),
  })
  assert.equal(_internal.refused(wrapped), true, "node wraps the refusal in an AggregateError")
  assert.equal(_internal.refused(Object.assign(new Error("the operation timed out"), { name: "TimeoutError" })), false)
  assert.equal(_internal.refused(Object.assign(new TypeError("fetch failed"), { cause: new Error("getaddrinfo ENOTFOUND") })), false)
  assert.equal(_internal.refused(new Error("500 Internal Server Error")), false)
})

test("the service is asked to listen on the endpoint's port", () => {
  const was = process.env.XIAOHONGSHU_MCP_URL
  try {
    delete process.env.XIAOHONGSHU_MCP_URL
    assert.equal(_internal.servicePort(), "18060")
    process.env.XIAOHONGSHU_MCP_URL = "http://127.0.0.1:9999/mcp"
    assert.equal(_internal.servicePort(), "9999")
    process.env.XIAOHONGSHU_MCP_URL = "::not a url::"
    assert.equal(_internal.servicePort(), "18060", "a broken endpoint must not lose the default port")
  } finally {
    if (was === undefined) delete process.env.XIAOHONGSHU_MCP_URL
    else process.env.XIAOHONGSHU_MCP_URL = was
  }
})

test("the binary follows XIAOHONGSHU_MCP_BIN", () => {
  const was = process.env.XIAOHONGSHU_MCP_BIN
  try {
    delete process.env.XIAOHONGSHU_MCP_BIN
    assert.match(_internal.serviceBin(), /\/Code\/xiaohongshu-mcp\/xiaohongshu-mcp-bin$/)
    process.env.XIAOHONGSHU_MCP_BIN = "/opt/xhs/bin"
    assert.equal(_internal.serviceBin(), "/opt/xhs/bin")
  } finally {
    if (was === undefined) delete process.env.XIAOHONGSHU_MCP_BIN
    else process.env.XIAOHONGSHU_MCP_BIN = was
  }
})

test("with autostart off, a closed port names the start command instead of starting it", async () => {
  const wasUrl = process.env.XIAOHONGSHU_MCP_URL
  const wasAuto = process.env.XIAOHONGSHU_AUTOSTART
  try {
    // :9 is the discard port: nothing listens, and connecting is refused at once.
    process.env.XIAOHONGSHU_MCP_URL = "http://127.0.0.1:9/mcp"
    process.env.XIAOHONGSHU_AUTOSTART = "0"
    await assert.rejects(
      () => _internal.callTool("check_login_status", {}, AbortSignal.timeout(5000)),
      (e) => /连不上小红书服务/.test(e.message) && /xiaohongshu-mcp-bin -headless/.test(e.message),
    )
  } finally {
    if (wasUrl === undefined) delete process.env.XIAOHONGSHU_MCP_URL
    else process.env.XIAOHONGSHU_MCP_URL = wasUrl
    if (wasAuto === undefined) delete process.env.XIAOHONGSHU_AUTOSTART
    else process.env.XIAOHONGSHU_AUTOSTART = wasAuto
  }
})
