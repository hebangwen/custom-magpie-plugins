// 索引的「代」与原子切换：迁移、边切边用、失败不激活、断点续跑。
// 不联网：嵌入函数由测试注入。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { ensureStore, readManifest, storeRoot } from "../lib/manifest.mjs"
import { loadIndex, invalidate, search } from "../lib/store.mjs"
import { startSwitch, autoSwitch } from "../lib/switch.mjs"
import { applyOptions } from "../lib/config.mjs"

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "mem-switch-"))
  process.env.XDG_CONFIG_HOME = root
  process.env.MEMORY_STATUS_FILE = join(root, "status.js")
  delete process.env.MEMORY_EMBED_URL
  delete process.env.MEMORY_EMBED_MODEL
  invalidate()
  const store = join(root, "magpie", "agent-memory")
  return {
    root,
    store,
    status: join(root, "status.js"),
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function b64(arr) {
  const f = new Float32Array(arr)
  return Buffer.from(f.buffer).toString("base64")
}

function seed(box, rows) {
  const dir = join(box.store, "sessions", "dsh")
  mkdirSync(dir, { recursive: true })
  for (const r of rows) {
    writeFileSync(
      join(dir, r.sid + ".json"),
      JSON.stringify({
        v: 1,
        agent: "dsh",
        sessionId: r.sid,
        cwd: "/work/app",
        ts: "2026-01-02T03:04:05.000Z",
        sourceFile: "/tmp/" + r.sid,
        sig: "sig-" + r.sid,
        model: r.model || "old",
        dim: r.vec.length,
        chunks: [{ i: 0, t: "记忆 " + r.sid, v: b64(r.vec) }],
      }),
    )
  }
}

const rows = [
  { sid: "s1", vec: [1, 0, 0, 0] },
  { sid: "s2", vec: [0, 1, 0, 0] },
]

const embedNew = async (texts) => texts.map(() => new Float32Array([0, 0, 1, 0]))

test("迁移：老目录认成第一代，active 用多数模型，其他模型的边车不参与检索", () => {
  const box = sandbox()
  try {
    seed(box, [...rows, { sid: "s3", vec: [0, 0, 0, 1], model: "other" }])
    const mf = ensureStore()
    assert.equal(mf.active.dir, "sessions")
    assert.equal(mf.active.model, "old")
    assert.equal(mf.active.sessions, 3)

    const idx = loadIndex()
    assert.equal(idx.model, "old")
    assert.equal(idx.items.length, 2)
    assert.equal(idx.mismatched, 1)
  } finally {
    box.cleanup()
  }
})

test("切换：没写完不激活，期间检索还是旧的一代；续跑完成后原子切换", async () => {
  const box = sandbox()
  try {
    seed(box, rows)
    ensureStore()

    const part = await startSwitch({ target: "new", url: "http://x/v1", limit: 1, embed: embedNew })
    assert.equal(part.ok, true)
    assert.equal(part.truncated, true)
    assert.equal(part.done, 1)

    const during = loadIndex()
    assert.equal(during.model, "old")
    assert.equal(during.items.length, 2)
    assert.deepEqual(Array.from(during.items[0].vec), [1, 0, 0, 0])
    assert.equal(readManifest().pending.done, 1)

    const done = await startSwitch({ target: "new", url: "http://x/v1", embed: embedNew })
    assert.equal(done.ok, true)
    assert.equal(done.switched, true)
    assert.equal(done.sessions, 2)
    assert.equal(done.chunks, 2)

    const mf = readManifest()
    assert.equal(mf.active.model, "new")
    assert.equal(mf.active.dir.startsWith("generations/"), true)
    assert.equal(mf.previous.model, "old")
    assert.equal(mf.pending, null)

    const after = loadIndex()
    assert.equal(after.model, "new")
    assert.deepEqual(Array.from(after.items[0].vec), [0, 0, 1, 0])

    // 老的一代还在（回滚用），sessions/ 目录从没被删
    assert.equal(existsSync(join(box.store, mf.previous.dir)), true)
    assert.equal(existsSync(join(box.store, "sessions")), true)
  } finally {
    box.cleanup()
  }
})

test("切换失败：不激活、pending 标成 failed，老索引照常服务", async () => {
  const box = sandbox()
  try {
    seed(box, rows)
    ensureStore()
    const boom = async () => {
      throw new Error("HTTP 404 model not found")
    }
    const out = await startSwitch({ target: "new", url: "http://x/v1", embed: boom })
    assert.equal(out.ok, false)
    assert.match(out.error, /404/)

    const mf = readManifest()
    assert.equal(mf.active.model, "old")
    assert.equal(mf.pending.state, "failed")
    assert.equal(loadIndex().items.length, 2)

    const retry = await startSwitch({ target: "new", url: "http://x/v1", embed: embedNew })
    assert.equal(retry.switched, true)
    assert.equal(readManifest().active.model, "new")
  } finally {
    box.cleanup()
  }
})

test("检索用索引所属的模型；维度对不上时明说，不拿错的向量硬算", async () => {
  const box = sandbox()
  try {
    seed(box, rows)
    ensureStore()

    const hit = await search("hello", { embed: async () => [new Float32Array([1, 0, 0, 0])] })
    assert.equal(hit.model, "old")
    assert.equal(hit.results[0].id, "dsh:s1:0")

    const bad = await search("hello", { embed: async () => [new Float32Array([1, 0, 0])] })
    assert.equal(bad.results.length, 0)
    assert.match(bad.note, /维度/)
  } finally {
    box.cleanup()
  }
})

test("配置改回当前模型：进行中的切换被取消，staging 目录清掉", async () => {
  const box = sandbox()
  try {
    seed(box, rows)
    ensureStore()
    await startSwitch({ target: "new", url: "http://x/v1", limit: 1, embed: embedNew })
    const pendingDir = readManifest().pending.dir

    const back = await startSwitch({ target: "old", url: "http://x/v1", embed: embedNew })
    assert.equal(back.switched, false)
    assert.equal(readManifest().pending, null)
    assert.equal(existsSync(join(box.store, pendingDir)), false)
    assert.equal(loadIndex().model, "old")
  } finally {
    box.cleanup()
  }
})

test("空库切换不调嵌入接口，直接激活一代空的", async () => {
  const box = sandbox()
  try {
    ensureStore()
    let calls = 0
    const out = await startSwitch({
      target: "new",
      url: "http://x/v1",
      embed: async (texts) => {
        calls++
        return texts.map(() => new Float32Array([1, 0]))
      },
    })
    assert.equal(out.switched, true)
    assert.equal(calls, 0)
    assert.equal(readManifest().active.sessions, 0)
    assert.equal(loadIndex().items.length, 0)
  } finally {
    box.cleanup()
  }
})

test("状态文件是页面能直接 <script> 的一行 JS，内容是清单里的进度", async () => {
  const box = sandbox()
  try {
    seed(box, rows)
    ensureStore()
    await startSwitch({ target: "new", url: "http://x/v1", limit: 1, embed: embedNew })
    const text = readFileSync(box.status, "utf8")
    assert.match(text, /^globalThis\.__memoryStatus = \{/)
    const json = JSON.parse(text.trim().replace(/^globalThis\.__memoryStatus = /, "").replace(/;$/, ""))
    assert.equal(json.state, "switching")
    assert.equal(json.pending.done, 1)
    assert.equal(json.pending.total, 2)
    assert.equal(json.pending.model, "new")
    assert.equal(json.active.model, "old")
    assert.equal(typeof json.at, "number")
  } finally {
    box.cleanup()
  }
})

test("清单只清理 generations/，sessions/ 与旧代留着", async () => {
  const box = sandbox()
  try {
    seed(box, rows)
    ensureStore()
    await startSwitch({ target: "new", url: "http://x/v1", embed: embedNew })
    const first = readManifest().active.dir
    await startSwitch({ target: "third", url: "http://x/v1", embed: async (texts) => texts.map(() => new Float32Array([0, 1, 0, 0])) })
    const gens = readdirSync(join(box.store, "generations"))
    assert.equal(gens.length, 2) // 新的一代 + 上一代，更早的已清掉
    assert.equal(existsSync(join(box.store, first)), true)
    assert.equal(existsSync(join(box.store, "sessions")), true)
  } finally {
    box.cleanup()
  }
})

test("清单写入是原子替换，读到的永远是完整 JSON", () => {
  const box = sandbox()
  try {
    seed(box, rows)
    ensureStore()
    const mf = readManifest()
    assert.equal(mf.v, 2)
    assert.ok(mf.active && mf.active.dir)
    assert.equal(storeRoot(), join(box.root, "magpie", "agent-memory"))
    assert.doesNotThrow(() => JSON.parse(readFileSync(join(storeRoot(), "index.json"), "utf8")))
  } finally {
    box.cleanup()
  }
})

test("开机路径：配置模型和索引不一致时 autoSwitch 自动重建并激活，检索期间仍用旧代", async () => {
  const box = sandbox()
  try {
    seed(box, rows)
    ensureStore()
    applyOptions({ embedModel: "new", embedUrl: "http://x/v1" })
    const job = autoSwitch({ embed: embedNew })
    assert.ok(job && typeof job.then === "function")
    const out = await job
    assert.equal(out.switched, true)
    assert.equal(readManifest().active.model, "new")
    assert.equal(loadIndex().model, "new")
  } finally {
    applyOptions({ embedModel: "siliconflow/BAAI/bge-m3", embedUrl: "http://127.0.0.1:3425/v1" })
    box.cleanup()
  }
})
