// magpie 插件：本机所有 agent 的会话记忆，用 bge-m3 向量化，做成 MCP 工具给
// 每个 agent 召回。
//
// 覆盖的会话来源（各自原生格式，插件直接读）：
//   • dsh       ~/.dsh/sessions/**/session.v4.jsonl[.zstd]
//   • codex     ~/.codex/sessions + archived_sessions 的 rollout-*.jsonl[.zst]
//   • claude    ~/.claude/projects/**/*.jsonl
//   • opencode  ~/.local/share/opencode/opencode.db (session_message/part)
//   • openclaw  ~/.openclaw/agents/*/agent/openclaw-agent.sqlite (transcript_events)
//   • zcode     ~/.zcode/cli/db/db.sqlite (session/message/part)
//   • qoder     ~/Library/Application Support/com.qoder.app.stable/main.sqlite (chat_sessions/chat_session_messages)
//   • workbuddy ~/.workbuddy/workbuddy.db (sessions) + ~/.workbuddy/memory/*_memory.md
//
// 向量化走本机 magpie 网关里已配好的 siliconflow/BAAI/bge-m3；网关不可用时
// 退回硅基流动官方 API。存储是每会话一个 JSON 边车（向量 base64 内联），
// 检索时读进内存做余弦。
//
// 工具：
//   memory_search  语义召回（query, k, agent, cwd, days）
//   memory_get     取一条命中全文（id）
//   memory_index   增量建索引（agent, days, limit, full）
//   memory_embed   把索引原子地切到当前嵌入模型（后台重建，可手动推进/续跑）
//   memory_add     把一段文字在线向量化写入索引（无需手写边车文件）
//   memory_stats   看索引规模

import { search, getById, stats } from "./lib/store.mjs"
import { runIndex, runReembed, upsertNote } from "./lib/indexer.mjs"
import { ALL_AGENTS } from "./lib/sources.mjs"
import { embedConfig } from "./lib/embed.mjs"
import { applyOptions, getConfig } from "./lib/config.mjs"
import { isBusy, switchProgress } from "./lib/switch.mjs"
import { boot } from "./lib/boot.mjs"
import { rebuildRunning } from "./lib/rebuild.mjs"

function fmtSearch(out, query) {
  if (!out.results.length) {
    return `没有命中。${out.note || "换个说法再试，或先建索引（memory_index）。"}`
  }
  const lines = [`查询「${query}」命中 ${out.results.length} 条（共 ${out.matched} 候选，模型 ${out.model}）：`, ""]
  if (out.skippedMismatched) {
    lines.push(`（另有 ${out.skippedMismatched} 个会话属于别的模型，当前索引模型是 ${out.model}，切换完成后才会参与检索。）`, "")
  }
  let i = 1
  for (const r of out.results) {
    lines.push(`${i}. [${r.agent}] 相似度 ${r.score} · ${r.ts || "?"}`)
    lines.push(`   session=${r.sessionId}${r.cwd ? " · " + r.cwd : ""}`)
    lines.push(`   id=${r.id}`)
    lines.push(`   ${r.snippet}`)
    lines.push("")
    i++
  }
  lines.push("要看某条全文：memory_get id=<上面的 id>")
  return lines.join("\n")
}

export const AgentMemoryPlugin = async (_input, options) => {
  // 页面（magpie.page）保存的 RAG 参数在 options 里；插件宿主因参数变化
  // 重启后会带新值重新调用这里。
  applyOptions(options || {})
  // 索引的清单在第一次运行时迁移；页面点了「重建索引」就后台重建，配置里的
  // 嵌入模型和当前索引不一致就后台换到新的一代。都不 await：工具要立刻可用，
  // 检索在后台工作期间继续用老的一代。
  try {
    boot(options || {})
  } catch {
    /* 存储不可用不挡工具注册 */
  }
  return {
  tool: {
    search: {
      description:
        `语义检索本机所有 agent（${ALL_AGENTS.join("/")}）过去会话的记忆。用 bge-m3 向量检索，` +
        "返回最相关的若干片段，带来源 agent、时间、会话 id、工作目录和相似度。用于回答「以前做过什么 / 上次怎么解决的 / 找那段讨论」这类问题。",
      args: {
        type: "object",
        properties: {
          query: { type: "string", description: "要检索的内容，自然语言即可" },
          k: { type: "number", description: "返回条数，默认 8，最多 50" },
          agent: { type: "string", description: `只查某个 agent，可选：${ALL_AGENTS.join("/")}` },
          cwd: { type: "string", description: "按工作目录过滤（子串匹配）" },
          days: { type: "number", description: "只查最近 N 天" },
        },
        required: ["query"],
      },
      async execute(args, ctx) {
        const c = getConfig()
        const out = await search(String(args.query || ""), {
          k: args.k ?? c.k,
          agent: args.agent,
          cwd: args.cwd,
          days: args.days ?? (c.days || undefined),
          minScore: c.minScore,
          signal: ctx?.abort,
        })
        return fmtSearch(out, args.query)
      },
    },

    get: {
      description: "用 memory_search 返回的 id 取该片段的完整文本与元数据。",
      args: {
        type: "object",
        properties: {
          id: { type: "string", description: "memory_search 结果里的 id，形如 dsh:<sessionId>:<n>" },
        },
        required: ["id"],
      },
      async execute(args) {
        const it = getById(String(args.id || ""))
        if (!it) return `没有这个 id：${args.id}`
        return [
          `agent=${it.agent} · session=${it.sessionId} · ${it.ts || "?"}`,
          it.cwd ? `cwd=${it.cwd}` : "",
          it.sourceFile ? `source=${it.sourceFile}` : "",
          "",
          it.text,
        ]
          .filter(Boolean)
          .join("\n")
      },
    },

    index: {
      description:
        "为本机会话建立/更新向量索引（增量：只处理新增或改动过的会话）。单次调用有时间上限，" +
        "返回 truncated=true 时再调用一次继续；全量可跑 bin/index.mjs。",
      args: {
        type: "object",
        properties: {
          agent: { type: "string", description: `只索引某个 agent（${ALL_AGENTS.join("/")}），不填则全部` },
          days: { type: "number", description: "只索引最近 N 天改动过的会话" },
          limit: { type: "number", description: "本次最多处理多少个会话" },
          full: { type: "boolean", description: "true 则忽略已有索引，全部重建" },
        },
      },
      async execute(args) {
        const out = await runIndex({
          agents: args.agent ? [String(args.agent)] : undefined,
          days: args.days,
          limit: args.limit,
          full: !!args.full,
          budgetMs: 45_000,
        })
        return JSON.stringify(out, null, 2)
      },
    },

    embed: {
      description:
        "重新向量化已有索引（不重读会话源，直接复用已存的分块文本调嵌入接口刷新向量）。" +
        "换嵌入模型（改设置页 embedModel/embedUrl）后调用一次即可把旧模型的向量全部刷新，" +
        "不需要再手工离线制作任何文件。单次有时间上限，返回 truncated=true 时再调用一次继续。",
      args: {
        type: "object",
        properties: {
          agent: { type: "string", description: `只刷新某个 agent 的边车（${ALL_AGENTS.join("/")}），不填则全部` },
          limit: { type: "number", description: "本次最多刷新多少个会话" },
          full: { type: "boolean", description: "true 则全部重嵌；默认只嵌 model 字段与当前配置不一致的（过期）边车" },
        },
      },
      async execute(args) {
        const out = await runReembed({
          agents: args.agent ? [String(args.agent)] : undefined,
          limit: args.limit,
          full: !!args.full,
          budgetMs: 45_000,
        })
        return JSON.stringify(out, null, 2)
      },
    },

    add: {
      description:
        "把一段文字作为自定义记忆条目直接写入记忆索引（在线向量化，落库即生效），替代手写边车文件离线制作向量。" +
        "传相同 id 再调用即更新该条目；id 不传则按内容自动去重。",
      args: {
        type: "object",
        properties: {
          text: { type: "string", description: "要记住的正文（纯文本）" },
          id: { type: "string", description: "条目 id（可选）；同 id 重复调用 = 更新这条记忆" },
          agent: { type: "string", description: "来源标签（默认 note），之后可用 memory_search 的 agent 参数过滤" },
          cwd: { type: "string", description: "关联的工作目录（可选）" },
        },
        required: ["text"],
      },
      async execute(args) {
        try {
          const out = await upsertNote({
            text: String(args.text || ""),
            id: args.id,
            agent: args.agent,
            cwd: args.cwd,
          })
          return JSON.stringify(out, null, 2)
        } catch (e) {
          return JSON.stringify({ ok: false, error: e.message }, null, 2)
        }
      },
    },

    stats: {
      description: "查看记忆索引的规模：会话数、片段数、各 agent 分布、维度与存储位置。",
      args: { type: "object", properties: {} },
      async execute() {
        const s = stats()
        const c = embedConfig()
        const rc = getConfig()
        return JSON.stringify(
          {
            ...s,
            embedUrl: c.gateway,
            embedModel: s.active.model,
            configuredModel: c.gatewayModel,
            configuredUrl: c.gateway,
            params: { k: rc.k, chunkSize: rc.chunkSize, chunkOverlap: rc.chunkOverlap, minScore: rc.minScore, days: rc.days, sources: rc.sources },
          },
          null,
          2,
        )
      },
    },
  },
  }
}

export const _internal = { fmtSearch }
