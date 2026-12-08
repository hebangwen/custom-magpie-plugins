// 页面上「重建索引」的后台任务：进度写进 status.js，完成/失败各有状态。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { startRebuild } from "../lib/rebuild.mjs"
import { invalidate } from "../lib/store.mjs"

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "mem-rebuild-"))
  process.env.XDG_CONFIG_HOME = root
  process.env.MEMORY_STATUS_FILE = join(root, "status.js")
  invalidate()
  return {
    root,
    status: join(root, "status.js"),
    read() {
      const text = readFileSync(this.status, "utf8")
      return JSON.parse(text.trim().replace(/^globalThis\.__memoryStatus = /, "").replace(/;$/, ""))
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test("重建进行中：status.js 里是 rebuilding，带会话进度", async () => {
  const box = sandbox()
  try {
    let mid = null
    const out = await startRebuild({
      run: async ({ onProgress }) => {
        onProgress(null, 0, { processed: 2, total: 5, chunks: 9, errors: [] })
        mid = box.read()
        return { indexed: 5, skipped: 0, empty: 0, total: 5, chunks: 12, errors: [], truncated: false }
      },
    })
    assert.equal(out.ok, true)
    assert.equal(mid.state, "rebuilding")
    assert.equal(mid.pending.kind, "rebuild")
    assert.equal(mid.pending.done, 2)
    assert.equal(mid.pending.total, 5)
    assert.equal(mid.pending.chunks, 9)
    // 完成之后不再是「进行中」
    assert.equal(box.read().state, "idle")
  } finally {
    box.cleanup()
  }
})

test("重建失败：status.js 里是 failed，带错误和重试提示", async () => {
  const box = sandbox()
  try {
    const out = await startRebuild({
      run: async () => {
        throw new Error("枚举会话失败：sqlite locked")
      },
    })
    assert.equal(out.ok, false)
    const st = box.read()
    assert.equal(st.state, "failed")
    assert.equal(st.pending.kind, "rebuild")
    assert.match(st.pending.error, /sqlite locked/)
  } finally {
    box.cleanup()
  }
})

test("重建部分失败：status 是 failed，清单里留下「上次失败」", async () => {
  const box = sandbox()
  try {
    const out = await startRebuild({
      run: async () => ({
        processed: 5,
        total: 5,
        chunks: 10,
        sessions: 4,
        errors: ["dsh/x: 向量化失败：请求超时（30s）"],
      }),
    })
    assert.equal(out.ok, false)
    const st = box.read()
    assert.equal(st.state, "failed")
    assert.equal(st.pending.kind, "rebuild")
    assert.equal(st.pending.failed, 1)
    assert.match(st.pending.error, /1 个会话失败/)
    assert.match(st.pending.error, /请求超时/)

    const mf = JSON.parse(readFileSync(join(box.root, "magpie", "agent-memory", "index.json"), "utf8"))
    assert.equal(mf.lastBuildResult.ok, false)
    assert.equal(mf.lastBuildResult.failed, 1)
  } finally {
    box.cleanup()
  }
})

test("重建长时间没有进展：停下并报错，不永远挂着", async () => {
  const box = sandbox()
  try {
    const out = await startRebuild({ inactivityMs: 120, run: () => new Promise(() => {}) })
    assert.equal(out.ok, false)
    assert.match(out.error, /没有进展/)
    const st = box.read()
    assert.equal(st.state, "failed")
    assert.match(st.pending.error, /没有进展/)
  } finally {
    box.cleanup()
  }
})
