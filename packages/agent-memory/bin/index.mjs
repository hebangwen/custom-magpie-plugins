#!/usr/bin/env node
// 全量 / 增量建索引、重新向量化的命令行入口。
//
//   node bin/index.mjs                 # 全部 agent，增量
//   node bin/index.mjs --full           # 忽略已有边车，全部重建
//   node bin/index.mjs --agent dsh --agent codex --days 30
//   node bin/index.mjs --limit 20       # 只处理 20 个会话（试跑）
//   node bin/index.mjs --reembed        # 把索引切到当前配置的嵌入模型
//                                       # （换模型后跑；--full 连未过期的也重嵌）
//
// 换模型的 reembed 是原子切换：新向量写进新的一代，全部完成后才激活，
// 期间检索继续用老索引；中断了下次接着跑。进度条画在同一行上，非 TTY
// 时退回每 20 个会话一行日志。
//
// 在 magpie 的 bun 宿主外跑也可以：默认的 node 没有 bun:sqlite，会跳过
// opencode/openclaw/zcode/qoder/workbuddy 的 sqlite 来源；用 `bun bin/index.mjs` 或
// `~/.cache/magpie/bun/*/magpie-bun bin/index.mjs` 则全部来源可用。

import { runIndex, runReembed } from "../lib/indexer.mjs"
import { stats } from "../lib/store.mjs"
import { applyOptions, loadOptionsFromDisk } from "../lib/config.mjs"
import { switchProgress } from "../lib/switch.mjs"

// 用页面上保存的那份参数（plugins.json），命令行与插件内行为一致。
applyOptions(loadOptionsFromDisk())

function parseArgs(argv) {
  const out = { agents: [], days: 0, limit: 0, full: false, reembed: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === "--full") out.full = true
    else if (a === "--reembed") out.reembed = true
    else if (a === "--agent") out.agents.push(next())
    else if (a.startsWith("--agent=")) out.agents.push(a.slice(8))
    else if (a === "--days") out.days = Number(next())
    else if (a.startsWith("--days=")) out.days = Number(a.slice(7))
    else if (a === "--limit") out.limit = Number(next())
    else if (a.startsWith("--limit=")) out.limit = Number(a.slice(8))
    else if (a === "-h" || a === "--help") {
      console.log("node bin/index.mjs [--full] [--reembed] [--agent NAME]... [--days N] [--limit N]")
      process.exit(0)
    }
  }
  return out
}

// ---- 一行进度条 -------------------------------------------------------------

const tty = process.stdout.isTTY
let lastBar = 0

function bar(label, done, total, extra) {
  if (!tty) return
  const now = Date.now()
  if (now - lastBar < 100 && done < total) return
  lastBar = now
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0
  const width = 24
  const filled = Math.round((pct / 100) * width)
  const line = `  ${label} [${"█".repeat(filled)}${"░".repeat(width - filled)}] ${String(pct).padStart(3)}% ${done}/${total}${extra ? " · " + extra : ""}`
  process.stdout.write("\r" + line)
}

function endBar() {
  if (tty) process.stdout.write("\n")
}

const args = parseArgs(process.argv.slice(2))
const isBun = typeof Bun !== "undefined"
console.log(
  `建索引：mode=${args.reembed ? "reembed" : "index"} agents=${args.agents.length ? args.agents.join(",") : "全部"} ` +
    `days=${args.reembed ? "不限" : args.days || "不限"} limit=${args.limit || "不限"} ` +
    `full=${args.full} runtime=${isBun ? "bun" : "node"}`,
)
if (!isBun) console.log("提示：node 下没有 bun:sqlite，opencode/openclaw/zcode/qoder/workbuddy 的 sqlite 来源会被跳过。")
if (args.reembed) {
  if (args.agents.length) console.log("提示：--reembed 是整库的原子切换，--agent 只对建索引有效，这里忽略。")
  if (args.days) console.log("提示：--reembed 复用已存分块，--days 不适用，这里忽略。")
  const now = switchProgress()
  if (now.pending) console.log(`切换已在进行：${now.pending.done}/${now.pending.total || "?"} 个会话，接着跑。`)
}

const t0 = Date.now()
const fn = args.reembed
  ? () =>
      runReembed({
        full: args.full,
        limit: args.limit,
        onProgress(s) {
          bar("重嵌", s.done, s.total, `${s.chunks} 块`)
          if (!tty && s.done % 20 === 0) console.log(`  …已重嵌 ${s.done}/${s.total} 个会话（${((Date.now() - t0) / 1000).toFixed(0)}s）`)
        },
      })
  : () =>
      runIndex({
        agents: args.agents.length ? args.agents : undefined,
        days: args.days,
        limit: args.limit,
        full: args.full,
        onProgress(_d, _chunks, s) {
          bar("索引", s.processed, s.total || s.processed, `${s.chunks} 块`)
          if (!tty && s.indexed % 20 === 0) console.log(`  …已索引 ${s.indexed} 个会话 / ${s.chunks} 块（${((Date.now() - t0) / 1000).toFixed(0)}s）`)
        },
      })
const res = await fn()
endBar()
console.log("\n=== 结果 ===")
console.log(JSON.stringify(res, null, 2))
console.log("\n=== 索引现状 ===")
console.log(JSON.stringify(stats(), null, 2))
