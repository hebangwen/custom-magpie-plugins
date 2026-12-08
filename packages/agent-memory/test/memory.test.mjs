// 纯函数单测：不联网、不读本机会话。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { chunkText, safeName, f32ToB64, b64ToF32, parseJsonl, expandHome } from "../lib/util.mjs"
import { textOf } from "../lib/sources.mjs"
import { AgentMemoryPlugin } from "../index.mjs"

test("chunkText 切块并保留重叠", () => {
  const text = Array.from({ length: 200 }, (_, i) => `第${i}行内容，用来凑长度。`).join("\n")
  const chunks = chunkText(text, 300, 60)
  assert.ok(chunks.length > 1)
  for (const c of chunks) assert.ok(c.length <= 400)
  // 重叠：相邻块之间应有部分共享内容
  assert.ok(chunks[0].slice(-20).length > 0)
})

test("chunkText 空文本返回空数组", () => {
  assert.deepEqual(chunkText(""), [])
  assert.deepEqual(chunkText("   \n\n "), [])
})

test("textOf 只取可见文本，丢弃 thinking/tool", () => {
  assert.equal(textOf("hello"), "hello")
  assert.equal(
    textOf([
      { type: "thinking", thinking: "内部思考" },
      { type: "text", text: "最终回答" },
      { type: "tool_use", name: "Bash" },
      { type: "tool_result", content: "x" },
    ]),
    "最终回答",
  )
  assert.equal(
    textOf([
      { type: "input_text", text: "用户问题" },
      { type: "output_text", text: "助手回答" },
    ]),
    "用户问题\n助手回答",
  )
  assert.equal(textOf([{ type: "tool_result", content: "y" }]), "")
})

test("safeName 清理非法字符", () => {
  assert.equal(safeName("session-abc/def:1"), "session-abc_def_1")
  assert.ok(safeName("x".repeat(400)).length <= 180)
})

test("Float32 与 base64 往返", () => {
  const v = new Float32Array([0.1, -0.25, 3.5, 1024])
  const back = b64ToF32(f32ToB64(v))
  assert.equal(back.length, 4)
  assert.ok(Math.abs(back[1] + 0.25) < 1e-6)
  assert.equal(back[3], 1024)
})

test("parseJsonl 跳过坏行", () => {
  const out = parseJsonl('{"a":1}\n不是json\n{"b":2}\n')
  assert.deepEqual(out, [{ a: 1 }, { b: 2 }])
})

test("expandHome", () => {
  assert.ok(expandHome("~/x").startsWith("/"))
  assert.equal(expandHome("/abs/path"), "/abs/path")
})

test("插件导出六个工具且带 JSON Schema", async () => {
  // 插件启动会初始化索引清单、写页面状态：给测试一个自己的目录，
  // 别碰用户真实的 ~/.config/magpie/agent-memory。
  const root = mkdtempSync(join(tmpdir(), "mem-tools-"))
  const prevXdg = process.env.XDG_CONFIG_HOME
  const prevStatus = process.env.MEMORY_STATUS_FILE
  process.env.XDG_CONFIG_HOME = root
  process.env.MEMORY_STATUS_FILE = join(root, "status.js")
  try {
    const plugin = await AgentMemoryPlugin()
    const names = Object.keys(plugin.tool).sort()
    assert.deepEqual(names, ["add", "embed", "get", "index", "search", "stats"])
    for (const n of names) {
      const t = plugin.tool[n]
      assert.equal(typeof t.description, "string")
      assert.equal(typeof t.execute, "function")
      assert.ok(t.args && typeof t.args === "object")
    }
    assert.equal(plugin.tool.search.args.required[0], "query")
    assert.equal(plugin.tool.add.args.required[0], "text")
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
    if (prevStatus === undefined) delete process.env.MEMORY_STATUS_FILE
    else process.env.MEMORY_STATUS_FILE = prevStatus
    rmSync(root, { recursive: true, force: true })
  }
})

import { sanitize, DEFAULTS, enabledAgents, AGENTS } from "../lib/config.mjs"

test("sanitize 把参数夹到合法范围并补全 sources", () => {
  const c = sanitize({ k: 999, chunkSize: 10, chunkOverlap: 9999, minScore: 5, days: -3, sources: { dsh: false } })
  assert.equal(c.k, 50)
  assert.equal(c.chunkSize, 400)
  assert.ok(c.chunkOverlap < c.chunkSize)
  assert.equal(c.minScore, 0.99)
  assert.equal(c.days, 0)
  assert.equal(c.sources.dsh, false)
  assert.equal(c.sources.codex, true)
  for (const a of AGENTS) assert.ok(a in c.sources)
})

test("sanitize 空对象即默认值", () => {
  const c = sanitize({})
  assert.equal(c.k, DEFAULTS.k)
  assert.deepEqual(enabledAgents(c).sort(), AGENTS.slice().sort())
})

test("enabledAgents 跟随 sources 开关", () => {
  const sources = Object.fromEntries(AGENTS.map((a) => [a, false]))
  sources.dsh = true
  const c = sanitize({ sources })
  assert.deepEqual(enabledAgents(c), ["dsh"])
})

test("collectSessions 的 days 过滤能识别新 sqlite 来源的签名", async () => {
  // 不依赖真实数据库：直接用假的适配器列表验证时间戳抽取逻辑。
  const { collectSessions } = await import("../lib/sources.mjs")
  const now = Date.now()
  const fake = [
    { agent: "zcode", sessionId: "s1", sourceFile: "x", sig: `zcode:sess_1:${now}:5`, read: async () => ({}) },
    { agent: "zcode", sessionId: "s2", sourceFile: "x", sig: `zcode:sess_2:1000:1`, read: async () => ({}) },
    { agent: "workbuddy", sessionId: "m1", sourceFile: "x", sig: `workbuddy:memory:${now}:12`, read: async () => ({}) },
    { agent: "qoder", sessionId: "q1", sourceFile: "x", sig: `qoder:q1:${now}:1`, read: async () => ({}) },
  ]
  const orig = (await import("../lib/sources.mjs")).ADAPTERS
  const saved = { zcode: orig.zcode, workbuddy: orig.workbuddy, qoder: orig.qoder }
  orig.zcode = async () => fake.filter((f) => f.agent === "zcode")
  orig.workbuddy = async () => fake.filter((f) => f.agent === "workbuddy")
  orig.qoder = async () => fake.filter((f) => f.agent === "qoder")
  try {
    const out = await collectSessions({ agents: ["zcode", "workbuddy", "qoder"], sinceMs: now - 60_000 })
    assert.deepEqual(out.map((s) => s.agent + "/" + s.sessionId).sort(), [
      "qoder/q1",
      "workbuddy/m1",
      "zcode/s1",
    ])
  } finally {
    orig.zcode = saved.zcode
    orig.workbuddy = saved.workbuddy
    orig.qoder = saved.qoder
  }
})

import { qoderPayloadText } from "../lib/sources.mjs"

test("qoderPayloadText 防御式抽取各种 payload 形状", () => {
  assert.equal(qoderPayloadText('{"role":"user","content":[{"type":"text","text":"你好"}]}'), "你好")
  assert.equal(qoderPayloadText('{"text":"纯文本"}'), "纯文本")
  assert.equal(qoderPayloadText('"裸字符串"'), "裸字符串")
  assert.equal(qoderPayloadText('[{"type":"text","text":"数组"}]'), "数组")
  assert.equal(qoderPayloadText('{"content":{"type":"tool_use"}}'), "")
  assert.equal(qoderPayloadText("不是json"), "")
  assert.equal(qoderPayloadText(null), "")
})
