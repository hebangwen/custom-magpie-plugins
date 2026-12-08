// 各 agent 的会话来源适配器：把本机散落在不同 agent 下的会话，统一成
//
//   Session = {
//     agent, sessionId, sourceFile, sig,
//     read: async () => ({ cwd, ts, messages: [{role, text, ts}] })
//   }
//
// 适配器只负责"找到会话"和"读出一段段对话文本"；向量化与存储不在这里。
// 所有来源都做成惰性的：枚举时只 stat 拿签名，真正解析留到 read()，
// 这样增量索引可以跳过没变过的会话而不必解压整份文件。

import { existsSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { readMaybeZstd, parseJsonl, walkFiles, isoOf } from "./util.mjs"

// ---- 通用文本抽取 -----------------------------------------------------------

// 系统注入的"噪音"用户消息：不是用户真正说的内容，索引里去掉。
const JUNK_PREFIX = [
  /^<system-reminder>/i,
  /^<available_skills>/i,
  /^# Environment/i,
  /^Current runtime context\./i,
  /^Current working directory:/i,
  /^Current DSH file policy:/i,
  /^Current DeepSeek Harness implementation/i,
  /^Current Web GUI URL:/i,
  /^Approval requests are auto-granted/i,
  /^Approval policy:/i,
  /^Time sampled while preparing/i,
  /^Browser time zone for this request/i,
  /^Elapsed since the preceding model-visible message/i,
]

function isJunk(text) {
  const head = text.slice(0, 120)
  return JUNK_PREFIX.some((re) => re.test(head))
}

// 从各种 content 结构里抽出可见文本，丢弃 reasoning / tool-call / tool_result
// / thinking 之类。role 无关，纯结构处理。
export function textOf(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const parts = []
    for (const c of content) {
      if (!c || typeof c !== "object") continue
      const t = c.type
      if (t === "text" || t === "input_text" || t === "output_text") {
        if (typeof c.text === "string" && c.text) parts.push(c.text)
      }
      // thinking / reasoning / tool_use / tool_call / tool_result / image … 跳过
    }
    return parts.join("\n")
  }
  return ""
}

function pushMsg(messages, role, text, ts) {
  if (!text) return
  const s = String(text).trim()
  if (!s) return
  if (role === "user" && isJunk(s)) return
  messages.push({ role, text: s, ts: isoOf(ts) })
}

// ---- dsh (~/.dsh/sessions/**/session.v4.jsonl[.zstd]) -----------------------

export function dshSessions() {
  const root = join(homedir(), ".dsh", "sessions")
  const files = walkFiles(root, (p) => /\/session\.v4\.jsonl(\.zstd)?$/.test(p) || /\/session\.[^/]*\.jsonl(\.zstd)?$/.test(p))
  return files.map((file) => {
    let st
    try {
      st = statSync(file)
    } catch {
      return null
    }
    // 目录名形如 session-<uuid>
    const m = /\/session-([0-9a-f-]+)\//i.exec(file.replace(/\\/g, "/"))
    const sessionId = m ? m[1] : file
    return {
      agent: "dsh",
      sessionId,
      sourceFile: file,
      sig: `dsh:${st.size}:${Math.round(st.mtimeMs)}`,
      async read() {
        const lines = parseJsonl(readMaybeZstd(file))
        let cwd = ""
        let ts = ""
        const messages = []
        for (const o of lines) {
          const type = o.type
          if (type === "session") {
            cwd = o.cwd || cwd
            ts = isoOf(o.createdAt ? o.createdAt : Date.now()) || ts
            continue
          }
          if (type === "user/message") {
            const d = o.data || {}
            if (d.source && d.source.kind === "time-context") continue
            pushMsg(messages, "user", textOf(d.content), o.time)
          } else if (type === "assistant/message") {
            const msg = (o.data || {}).message || {}
            pushMsg(messages, "assistant", textOf(msg.content), o.time)
          } else if (type === "session/title" && !ts) {
            ts = isoOf(o.time) || ts
          }
        }
        return { cwd, ts, messages }
      },
    }
  }).filter(Boolean)
}

// ---- codex (~/.codex/sessions, ~/.codex/archived_sessions) ------------------

export function codexSessions() {
  const roots = [join(homedir(), ".codex", "sessions"), join(homedir(), ".codex", "archived_sessions")]
  const files = []
  for (const r of roots) {
    for (const f of walkFiles(r, (p) => /\/rollout-.*\.jsonl(\.zst)?$/i.test(p) || /\/rollout-.*\.jsonl(\.zstd)?$/i.test(p))) {
      files.push(f)
    }
  }
  return files.map((file) => {
    let st
    try {
      st = statSync(file)
    } catch {
      return null
    }
    const m = /rollout-.*?([0-9a-f]{8}-[0-9a-f-]{27,})/i.exec(file)
    const sessionId = m ? m[1] : file
    return {
      agent: "codex",
      sessionId,
      sourceFile: file,
      sig: `codex:${st.size}:${Math.round(st.mtimeMs)}`,
      async read() {
        const lines = parseJsonl(readMaybeZstd(file))
        let cwd = ""
        let ts = ""
        const messages = []
        for (const o of lines) {
          const p = o.payload || {}
          if (o.type === "session_meta") {
            cwd = p.cwd || cwd
            ts = isoOf(p.timestamp) || isoOf(o.timestamp) || ts
            continue
          }
          if (o.type === "response_item" && p.type === "message") {
            const role = p.role
            if (role !== "user" && role !== "assistant") continue
            pushMsg(messages, role, textOf(p.content), o.timestamp)
          }
        }
        return { cwd, ts, messages }
      },
    }
  }).filter(Boolean)
}

// ---- claude code (~/.claude/projects/**/*.jsonl) ---------------------------

export function claudeSessions() {
  const root = join(homedir(), ".claude", "projects")
  const files = walkFiles(root, (p) => /\.jsonl$/i.test(p))
  return files.map((file) => {
    let st
    try {
      st = statSync(file)
    } catch {
      return null
    }
    const base = file.split("/").pop() || file
    const sessionId = base.replace(/\.jsonl$/i, "")
    return {
      agent: "claude",
      sessionId,
      sourceFile: file,
      sig: `claude:${st.size}:${Math.round(st.mtimeMs)}`,
      async read() {
        const lines = parseJsonl(readMaybeZstd(file))
        let cwd = ""
        let ts = ""
        const messages = []
        for (const o of lines) {
          if (o.cwd) cwd = o.cwd
          const type = o.type
          if (type !== "user" && type !== "assistant") continue
          const msg = o.message || {}
          pushMsg(messages, type, textOf(msg.content), o.timestamp)
          if (!ts && o.timestamp) ts = isoOf(o.timestamp)
        }
        return { cwd, ts, messages }
      },
    }
  }).filter(Boolean)
}

// ---- 打开只读 sqlite（Bun 内置 bun:sqlite） --------------------------------

async function openReadonlySqlite(file) {
  try {
    const mod = await import("bun:sqlite")
    const Database = mod.Database || mod.default
    if (!Database) return null
    return new Database(file, { readonly: true })
  } catch {
    return null
  }
}

// ---- opencode (~/.local/share/opencode/opencode.db) -----------------------

export async function opencodeSessions() {
  const candidates = [
    join(homedir(), ".local", "share", "opencode", "opencode.db"),
    join(homedir(), ".config", "opencode", "opencode.db"),
  ]
  const file = candidates.find((p) => existsSync(p))
  if (!file) return []
  const db = await openReadonlySqlite(file)
  if (!db) return []
  let rows
  try {
    rows = db.query("select id, project_id, directory, time_created, time_updated from session_v2").all()
  } catch {
    return []
  }
  const sessions = []
  for (const r of rows) {
    const sigMs = Number(r.time_updated || r.time_created || 0)
    sessions.push({
      agent: "opencode",
      sessionId: r.id,
      sourceFile: file,
      sig: `opencode:${r.id}:${sigMs}`,
      async read() {
        const messages = []
        let msgs
        try {
          msgs = db.query("select id, data, time_created from session_message where session_id = ? order by time_created, seq").all(r.id)
        } catch {
          msgs = []
        }
        for (const m of msgs) {
          let data = {}
          try {
            data = JSON.parse(m.data)
          } catch {}
          const role = data.role || "assistant"
          let parts = []
          try {
            parts = db.query("select type, data from session_part where message_id = ? order by ordinal").all(m.id)
          } catch {}
          const texts = []
          for (const p of parts) {
            try {
              const pd = JSON.parse(p.data)
              if (p.type === "text" && pd.text) texts.push(pd.text)
            } catch {}
          }
          if (texts.length === 0 && typeof data.text === "string") texts.push(data.text)
          pushMsg(messages, role, texts.join("\n"), m.time_created)
        }
        return { cwd: r.directory || "", ts: isoOf(sigMs), messages }
      },
    })
  }
  return sessions
}

// ---- openclaw (~/.openclaw/agents/*/agent/openclaw-agent.sqlite) -----------

export async function openclawSessions() {
  const root = join(homedir(), ".openclaw", "agents")
  const files = walkFiles(root, (p) => /\/openclaw-agent\.sqlite$/.test(p))
  const sessions = []
  for (const file of files) {
    const agentName = (file.match(/\/agents\/([^/]+)\//) || [])[1] || "openclaw"
    const db = await openReadonlySqlite(file)
    if (!db) continue
    let rows
    try {
      rows = db.query("select session_id, count(*) n, max(created_at) mx from transcript_events group by session_id").all()
    } catch {
      continue
    }
    for (const r of rows) {
      const sid = r.session_id
      sessions.push({
        agent: "openclaw",
        sessionId: sid,
        sourceFile: file,
        sig: `openclaw:${agentName}:${sid}:${r.n}:${r.mx}`,
        async read() {
          const messages = []
          let cwd = ""
          let ts = isoOf(Number(r.mx))
          let evs
          try {
            evs = db.query(
              "select event_json, event_zstd, created_at from transcript_events where session_id = ? order by seq",
            ).all(sid)
          } catch {
            evs = []
          }
          for (const e of evs) {
            let o = null
            if (e.event_json) {
              try {
                o = JSON.parse(e.event_json)
              } catch {}
            }
            if (!o) continue
            if (o.type === "session") {
              cwd = o.cwd || cwd
              if (o.timestamp) ts = isoOf(o.timestamp) || ts
              continue
            }
            if (o.type === "message") {
              const msg = o.message || {}
              const role = msg.role === "user" ? "user" : msg.role === "assistant" ? "assistant" : ""
              if (!role) continue
              pushMsg(messages, role, textOf(msg.content), o.timestamp || e.created_at)
            }
          }
          return { cwd, ts, messages }
        },
      })
    }
  }
  return sessions
}

// ---- zcode (~/.zcode/cli/db/db.sqlite) --------------------------------------

export async function zcodeSessions() {
  const file = join(homedir(), ".zcode", "cli", "db", "db.sqlite")
  if (!existsSync(file)) return []
  const db = await openReadonlySqlite(file)
  if (!db) return []
  let rows
  try {
    rows = db.query("select session_id, count(*) n, max(time_updated) mx from message group by session_id").all()
  } catch {
    return []
  }
  const sessions = []
  for (const r of rows) {
    const sid = r.session_id
    sessions.push({
      agent: "zcode",
      sessionId: sid,
      sourceFile: file,
      sig: `zcode:${sid}:${Number(r.mx || 0)}:${r.n}`,
      async read() {
        const messages = []
        let cwd = ""
        let ts = ""
        let srow
        try {
          srow = db.query("select directory, time_created, time_deleted from session where id = ?").get(sid)
        } catch {
          srow = null
        }
        if (srow?.time_deleted) return { cwd, ts, messages }
        cwd = srow?.directory || ""
        ts = isoOf(Number(srow?.time_created || 0))
        let msgs
        try {
          msgs = db.query(
            "select id, data, time_created from message where session_id = ? order by sequence, time_created, id",
          ).all(sid)
        } catch {
          msgs = []
        }
        for (const m of msgs) {
          let d = {}
          try {
            d = JSON.parse(m.data)
          } catch {}
          const role = d.role === "user" ? "user" : d.role === "assistant" ? "assistant" : ""
          if (!role) continue
          let parts = []
          try {
            parts = db.query("select data from part where message_id = ? order by sequence, time_created, id").all(m.id)
          } catch {}
          const texts = []
          for (const p of parts) {
            let pd = null
            try {
              pd = JSON.parse(p.data)
            } catch {}
            if (pd && pd.type === "text" && typeof pd.text === "string") texts.push(pd.text)
          }
          pushMsg(messages, role, texts.join("\n"), d.time?.created || m.time_created)
        }
        return { cwd, ts, messages }
      },
    })
  }
  return sessions
}

// ---- qoder (~/Library/Application Support/com.qoder.app.stable/main.sqlite) -

// qoder 的 payload_json 结构版本较多，这里做防御式抽取：字符串、数组、
// {content|parts|segments|text} 都认，抽不出就空着。
export function qoderPayloadText(payloadJson) {
  let o
  try {
    o = typeof payloadJson === "string" ? JSON.parse(payloadJson) : payloadJson
  } catch {
    return ""
  }
  if (o == null) return ""
  if (typeof o === "string") return o
  if (Array.isArray(o)) return textOf(o)
  if (typeof o !== "object") return ""
  return (
    textOf(o.content) ||
    textOf(o.parts) ||
    textOf(o.segments) ||
    (typeof o.text === "string" ? o.text : "") ||
    textOf(o.message?.content)
  )
}

function msTimestamp(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  // 秒级时间戳（< 1e12）升到毫秒
  return n < 1e12 ? n * 1000 : n
}

export async function qoderSessions() {
  const candidates = [
    join(homedir(), "Library", "Application Support", "com.qoder.app.stable", "main.sqlite"),
    join(homedir(), ".qoder", "main.sqlite"),
  ]
  const file = candidates.find((p) => existsSync(p))
  if (!file) return []
  const db = await openReadonlySqlite(file)
  if (!db) return []
  let rows
  try {
    rows = db.query("select session_id, title, cwd, created_at, updated_at from chat_sessions").all()
  } catch {
    return []
  }
  const sessions = []
  for (const r of rows) {
    const ts = msTimestamp(r.updated_at || r.created_at)
    sessions.push({
      agent: "qoder",
      sessionId: r.session_id,
      sourceFile: file,
      sig: `qoder:${r.session_id}:${ts}:1`,
      async read() {
        const messages = []
        let msgs
        try {
          msgs = db.query(
            "select payload_json, role, created_at from chat_session_messages where session_id = ? order by sequence",
          ).all(r.session_id)
        } catch {
          msgs = []
        }
        for (const m of msgs) {
          const role = m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : ""
          if (!role) continue
          pushMsg(messages, role, qoderPayloadText(m.payload_json), msTimestamp(m.created_at))
        }
        // 本地只落了会话元数据（消息在云端）时，把标题做成一条可检索记录。
        if (!messages.length && r.title) {
          pushMsg(messages, "user", `会话标题：${r.title}`, ts)
        }
        return { cwd: r.cwd || "", ts: isoOf(ts), messages }
      },
    })
  }
  return sessions
}

// ---- workbuddy (~/.workbuddy/workbuddy.db + ~/.workbuddy/memory/*_memory.md)

export async function workbuddySessions() {
  const out = []
  // 1) workbuddy 自己的记忆档案 markdown
  const memRoot = join(homedir(), ".workbuddy", "memory")
  for (const file of walkFiles(memRoot, (p) => /_memory\.md$/i.test(p) && !/\.bak$/i.test(p))) {
    let st
    try {
      st = statSync(file)
    } catch {
      continue
    }
    out.push({
      agent: "workbuddy",
      sessionId: `memory-${(file.match(/\/([^/]+)_memory\.md$/) || [])[1] || "user"}`,
      sourceFile: file,
      sig: `workbuddy:memory:${Math.round(st.mtimeMs)}:${st.size}`,
      async read() {
        let text = ""
        try {
          text = (await import("node:fs")).readFileSync(file, "utf8")
        } catch {}
        // 尾部的 RAW_JSON 机器注释不进索引
        const cut = text.indexOf("RAW_JSON_START")
        if (cut > 0) text = text.slice(0, cut)
        const messages = []
        pushMsg(messages, "user", text, st.mtimeMs)
        return { cwd: "", ts: isoOf(st.mtimeMs), messages }
      },
    })
  }
  // 2) 会话元数据（消息本体在服务端，标题先入索引）
  const file = join(homedir(), ".workbuddy", "workbuddy.db")
  if (existsSync(file)) {
    const db = await openReadonlySqlite(file)
    if (db) {
      let rows
      try {
        rows = db.query("select id, cwd, title, custom_title, created_at, updated_at, deleted_at from sessions").all()
      } catch {
        rows = []
      }
      for (const r of rows) {
        if (r.deleted_at) continue
        const ts = msTimestamp(r.updated_at || r.created_at)
        out.push({
          agent: "workbuddy",
          sessionId: r.id,
          sourceFile: file,
          sig: `workbuddy:${r.id}:${ts}:1`,
          async read() {
            const messages = []
            const title = r.custom_title || r.title
            if (title) pushMsg(messages, "user", `会话标题：${title}`, ts)
            return { cwd: r.cwd || "", ts: isoOf(ts), messages }
          },
        })
      }
    }
  }
  return out
}

// ---- 汇总 -------------------------------------------------------------------

export const ADAPTERS = {
  dsh: dshSessions,
  codex: codexSessions,
  claude: claudeSessions,
  opencode: opencodeSessions,
  openclaw: openclawSessions,
  zcode: zcodeSessions,
  qoder: qoderSessions,
  workbuddy: workbuddySessions,
}

export const ALL_AGENTS = Object.keys(ADAPTERS)

// 收集指定 agent 的会话描述符（不解析内容）。
export async function collectSessions({ agents, sinceMs = 0 } = {}) {
  const want = agents && agents.length ? agents : ALL_AGENTS
  const out = []
  for (const name of want) {
    const fn = ADAPTERS[name]
    if (!fn) continue
    let list = []
    try {
      list = await fn()
    } catch (e) {
      out.push({ _error: `${name}: ${e.message}` })
      continue
    }
    for (const s of list) {
      if (sinceMs) {
        // dsh/codex/claude：agent:size:mtime；其余 sqlite 来源：agent:id:ms[:count]
        let m = /^(?:dsh|codex|claude):(\d+):(\d+)$/.exec(s.sig)
        let mt = m ? Number(m[2]) : 0
        if (!mt) {
          m = /^(?:zcode|opencode|qoder|workbuddy):[^:]*:(\d+)(?::\d+)?$/.exec(s.sig)
          mt = m ? Number(m[1]) : 0
        }
        if (mt && mt < sinceMs) continue
      }
      out.push(s)
    }
  }
  return out
}
