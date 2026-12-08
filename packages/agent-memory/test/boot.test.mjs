// 启动时的取舍：页面发来的重建请求、待切换的模型、空库认模型，各自走哪条路。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { boot } from "../lib/boot.mjs"
import { ensureStore, readManifest, beginPending } from "../lib/manifest.mjs"
import { invalidate } from "../lib/store.mjs"
import { applyOptions } from "../lib/config.mjs"

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "mem-boot-"))
  process.env.XDG_CONFIG_HOME = root
  process.env.MEMORY_STATUS_FILE = join(root, "status.js")
  delete process.env.MEMORY_EMBED_URL
  delete process.env.MEMORY_EMBED_MODEL
  invalidate()
  const store = join(root, "magpie", "agent-memory")
  return {
    root,
    store,
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function seedOld(box, model = "old") {
  const dir = join(box.store, "sessions", "dsh")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "s1.json"),
    JSON.stringify({
      v: 1,
      agent: "dsh",
      sessionId: "s1",
      cwd: "/x",
      ts: "2026-01-01T00:00:00.000Z",
      sourceFile: "x",
      sig: "sig-s1",
      model,
      dim: 2,
      chunks: [{ i: 0, t: "hello", v: Buffer.from(new Float32Array([1, 0]).buffer).toString("base64") }],
    }),
  )
}

function spies() {
  const calls = { switch: 0, rebuild: 0 }
  return {
    calls,
    autoSwitch() {
      calls.switch++
      return null
    },
    spawnRebuild() {
      calls.rebuild++
      return null
    },
  }
}

test("空库先认下配置里的模型，没有请求时只刷新状态", () => {
  const box = sandbox()
  try {
    const s = spies()
    const out = boot({}, { autoSwitch: s.autoSwitch, spawnRebuild: s.spawnRebuild })
    assert.equal(out.action, "switch")
    assert.deepEqual(s.calls, { switch: 1, rebuild: 0 })
    assert.equal(readManifest().active.model, "siliconflow/BAAI/bge-m3")
  } finally {
    box.cleanup()
  }
})

test("buildRequest 变新：开始重建，且同一个请求号只做一次", () => {
  const box = sandbox()
  try {
    seedOld(box, "siliconflow/BAAI/bge-m3")
    ensureStore()
    const s = spies()

    const out = boot({ buildRequest: 1700000000001 }, { autoSwitch: s.autoSwitch, spawnRebuild: s.spawnRebuild })
    assert.equal(out.action, "rebuild")
    assert.deepEqual(s.calls, { switch: 0, rebuild: 1 })
    assert.equal(readManifest().lastBuild, 1700000000001)

    // 同一个请求号再来一次（宿主重启）不会再重建；此时只会走常规的切换检查
    s.calls.switch = 0
    boot({ buildRequest: 1700000000001 }, { autoSwitch: s.autoSwitch, spawnRebuild: s.spawnRebuild })
    assert.deepEqual(s.calls, { switch: 1, rebuild: 1 })
  } finally {
    box.cleanup()
  }
})

test("重建请求遇上待切换的模型：先把切换跑完，重建这次不做", () => {
  const box = sandbox()
  try {
    seedOld(box, "siliconflow/BAAI/bge-m3")
    ensureStore()
    beginPending({ model: "next/model", url: "http://x/v1" })
    const s = spies()
    const out = boot({ buildRequest: 42 }, { autoSwitch: s.autoSwitch, spawnRebuild: s.spawnRebuild })
    assert.equal(out.action, "switch")
    assert.deepEqual(s.calls, { switch: 1, rebuild: 0 })
    assert.equal(readManifest().lastBuild, 42)
  } finally {
    box.cleanup()
  }
})

test("重建请求遇上模型不一致：走切换，不重建", () => {
  const box = sandbox()
  try {
    seedOld(box, "old")
    ensureStore()
    applyOptions({ embedModel: "new/model", embedUrl: "http://x/v1" })
    const s = spies()
    const out = boot({ buildRequest: 7 }, { autoSwitch: s.autoSwitch, spawnRebuild: s.spawnRebuild })
    assert.equal(out.action, "switch")
    assert.deepEqual(s.calls, { switch: 1, rebuild: 0 })
  } finally {
    applyOptions({ embedModel: "siliconflow/BAAI/bge-m3", embedUrl: "http://127.0.0.1:3425/v1" })
    box.cleanup()
  }
})
