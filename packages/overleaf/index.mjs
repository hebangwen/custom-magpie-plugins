// magpie 插件：把 Overleaf 项目变成一组 MCP 工具（列项目、读文件、改稿、编译、
// 下载 PDF、看审阅评论），挂在 magpie 的 plugin-tools 端点上，每个 agent 都能用。
//
// 全部在本进程里完成，没有外部命令、没有 npm 依赖：
//   • 网页接口（项目列表、编译、评论、文件下载）走 fetch；
//   • 编辑器接口（文件树、读、写）走 Overleaf 自己的 Socket.IO 0.9 协议，
//     文档保存是 ShareJS 的 OT（操作变换）——那一段在 lib/ 里实现，见 lib/ot.mjs。
//
// 认证用一份浏览器会话 cookie：overleaf_session2 等价于账号登录态。放置位置见
// loadAuth()；用 jar 文件时，插件会把刷新后的 cookie 写回同一个文件。

import { readFileSync } from "node:fs"
import { homedir } from "node:os"

import { OverleafError } from "./lib/errors.mjs"
import { CookieJar } from "./lib/cookies.mjs"
import { OverleafClient } from "./lib/ops.mjs"

const DEFAULT_BASE_URL = "https://www.overleaf.com"
const DEFAULT_TIMEOUT_MS = 30_000
const COMPILE_TIMEOUT_MS = 45_000
const MAX_TIMEOUT_MS = 50_000

// 编译结果里的 buildRef 是个不透明凭据。它只对 overleaf_log 有用，所以记在进程
// 里，让「编译 → 看日志」不用经过 agent 的上下文；显式给 buildRef 仍然优先。
const lastBuilds = new Map()

// ---- 配置 -------------------------------------------------------------------

const pluginHome = () => `${homedir()}/.config/magpie/overleaf`

/** cookie jar 与裸会话的查找顺序：环境变量在前，约定位置在后。 */
function authSources() {
  return [
    ...(process.env.OVERLEAF_COOKIE_JAR_FILE ? [{ kind: "jar", path: process.env.OVERLEAF_COOKIE_JAR_FILE }] : []),
    { kind: "jar", path: `${pluginHome()}/cookies.txt` },
    // 上一版插件（以及 overleaf-web-mcp CLI）的默认位置，升级过来的人直接用。
    { kind: "jar", path: `${homedir()}/Library/Application Support/overleaf-web-mcp/cookies.txt` },
    ...(process.env.OVERLEAF_SESSION ? [{ kind: "session", value: process.env.OVERLEAF_SESSION }] : []),
    { kind: "session", path: `${pluginHome()}/session.txt` },
  ]
}

const baseUrl = () => (process.env.OVERLEAF_BASE_URL || "").trim() || DEFAULT_BASE_URL

const callTimeout = () => {
  const raw = Number((process.env.OVERLEAF_TIMEOUT_MS || "").trim())
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
}

const missingAuth = () => {
  throw new OverleafError(
    "AUTH_EXPIRED",
    [
      "没有找到 Overleaf 会话。给插件一份浏览器里的 cookie，两种写法：",
      `  1) 把 cookie 存成 ${pluginHome()}/session.txt，内容一行：overleaf_session2=<值>`,
      `  2) 存成 Netscape 格式的 cookies.txt，放在 ${pluginHome()}/cookies.txt`,
      "   （也可以用环境变量 OVERLEAF_SESSION，或 OVERLEAF_COOKIE_JAR_FILE 指向别处的 jar）",
      "取值：浏览器打开 overleaf.com → DevTools → Application → Cookies → overleaf_session2。",
    ].join("\n"),
  )
}

/** 读取会话：环境变量 → 插件目录 → 旧 CLI 的位置。 */
function loadAuth() {
  for (const source of authSources()) {
    if (source.kind === "jar") {
      const jar = CookieJar.load(source.path)
      if (jar && jar.size > 0) return jar
      continue
    }
    if (source.value) return CookieJar.fromSession(source.value, baseUrl())
    if (source.path) {
      try {
        const text = readFileSync(source.path, "utf8")
        const match = /overleaf_session2\s*=\s*(\S+)/.exec(text) || /^\s*(\S{20,})\s*$/m.exec(text)
        // A bare session file cannot be refreshed in place; the browser's cookie
        // is the authority, and a 5-day sliding expiry survives normal use.
        if (match) return CookieJar.fromSession(match[1], baseUrl())
      } catch {}
    }
  }
  missingAuth()
}

let client
function getClient() {
  if (!client) {
    client = new OverleafClient({ baseUrl: baseUrl(), jar: loadAuth(), timeoutMs: callTimeout() })
  }
  return client
}

// 测试与热重载用：丢掉缓存的客户端与项目 socket。
export function resetClient() {
  try {
    client?.closeAll?.()
  } catch {}
  client = undefined
  lastBuilds.clear()
}

// ---- 错误怎么说人话 ---------------------------------------------------------

const HINTS = {
  AUTH_EXPIRED: () =>
    "Overleaf 会话无效或已过期。重新拿一份 overleaf_session2 的 cookie 覆盖掉旧文件；" +
    `约定位置是 ${pluginHome()}/session.txt 或 ${pluginHome()}/cookies.txt。`,
  PERMISSION_DENIED: "你的账号在这个项目里没有这个权限（只读协作者不能改稿）。",
  REVISION_CONFLICT: "文档在你读完以后被改过了（可能你同时在网页端编辑）。重新读一次拿新的 revision 再写，别用旧的覆盖。",
  OUTCOME_UNKNOWN: "写入结果未知——可能已经写进去了。先读一次确认，不要直接重跑。",
  TIMEOUT: "这次调用超时了。写操作的结果可能未知：先读一次确认，再决定要不要重试。",
  COMPILE_TIMEOUT: "编译超时（免费账号有编译时间上限）。用 draft 模式，或减少内容再试。",
  COMPILE_UNAVAILABLE: "Overleaf 的编译服务暂时不可用，稍后重试。",
  RATE_LIMITED: "Overleaf 限流了，等一会儿再试。",
  NOT_FOUND: "项目或文件不存在，先用 overleaf_projects / overleaf_tree 确认。",
  INVALID_ARGUMENT: "参数不对，按工具说明改一次再试。",
  UPDATE_TOO_LARGE: "这次改动没法安全表达（比如要重写文档里已有的表情字符），拆小一点再试。",
  PROTOCOL_UNSUPPORTED: "Overleaf 换了接口，这个版本的插件读不懂；升级 magpie-overleaf 试试。",
  REMOTE_ERROR: "Overleaf 回了错，原因在下面的消息里。",
}

const hintOf = (code) => {
  const hint = HINTS[code]
  return typeof hint === "function" ? hint() : hint || ""
}

// ---- 项目与路径 --------------------------------------------------------------

const isProjectId = (value) => /^[0-9a-f]{24}$/i.test(String(value || "").trim())

const labelOf = (project) => (project?.name ? `${project.name}（${project.id}）` : String(project?.id ?? project ?? "?"))

/** 项目 id 直用；项目名先查一遍，重名就列候选，不猜。 */
async function resolveProject(ref) {
  const wanted = String(ref ?? "").trim()
  if (!wanted) throw new OverleafError("INVALID_ARGUMENT", "要指定项目：项目 id，或项目名（可用 overleaf_projects 查）。")
  if (isProjectId(wanted)) return { id: wanted, name: "" }

  const listed = await getClient().listProjects({ query: wanted, limit: 200 })
  const lower = wanted.toLowerCase()
  const exact = listed.projects.filter((project) => String(project.name).toLowerCase() === lower)
  const pool = exact.length > 0 ? exact : listed.projects.filter((project) => String(project.name).toLowerCase().includes(lower))

  if (pool.length === 1) return { id: pool[0].id, name: pool[0].name }
  if (pool.length > 1) {
    const lines = pool.map((project) => `  - ${project.name}  id=${project.id}`).join("\n")
    throw new OverleafError("INVALID_ARGUMENT", `「${wanted}」匹配到 ${pool.length} 个项目，说清楚是哪个（用 id）：\n${lines}`)
  }
  const all = await getClient().listProjects({ limit: 200 })
  const names = all.projects.map((project) => `  - ${project.name}  id=${project.id}`).join("\n") || "  （这个账号下没有项目）"
  throw new OverleafError("INVALID_ARGUMENT", `找不到叫「${wanted}」的项目。现有项目：\n${names}`)
}

const normalizePath = (value) => String(value ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "")

function requirePath(value) {
  const path = normalizePath(value)
  if (!path) throw new OverleafError("INVALID_ARGUMENT", "要指定项目里的文件路径，例如 main.tex。")
  return path
}

// ---- 结果怎么讲给 agent 听 ---------------------------------------------------

const stamp = (iso) => {
  if (!iso) return "?"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)
  const pad = (n) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const kb = (bytes) => (Number(bytes) > 1024 ? `${Math.round(Number(bytes) / 1024)} KB` : `${Number(bytes) || 0} B`)

function fmtProjects(out, query) {
  if (!out?.projects?.length) return query ? `没有匹配「${query}」的项目。` : "这个账号下没有项目。"
  const lines = [
    `${out.projects.length} 个项目${query ? `（匹配「${query}」）` : ""}` +
      (Number.isFinite(out.totalProjects) && out.totalProjects !== out.projects.length ? ` · 全库 ${out.totalProjects} 个` : ""),
  ]
  for (const project of out.projects) {
    const flags = [project.archived ? "已归档" : "", project.trashed ? "回收站" : ""].filter(Boolean)
    lines.push(
      `- ${project.name}  id=${project.id}  ${project.accessLevel || "?"}  更新 ${stamp(project.lastUpdated)}${flags.length ? "  " + flags.join(" ") : ""}`,
    )
  }
  return lines.join("\n")
}

function fmtTree(out, ref) {
  const entities = Array.isArray(out?.entities) ? out.entities : []
  const root = out?.rootDocPath || ""
  const lines = [
    `项目 ${ref} · 编译器 ${out?.compiler || "?"}${out?.imageName ? `（${out.imageName}）` : ""}` +
      `${root ? ` · 主文档 ${root}` : " · 没有设置主文档"}${out?.trackChangesActive ? " · track changes 开着" : ""}` +
      `${out?.permissionsLevel ? ` · 权限 ${out.permissionsLevel}` : ""}`,
    `${entities.length} 个文件：`,
  ]
  for (const entity of [...entities].sort((a, b) => String(a.path).localeCompare(String(b.path)))) {
    const mark = entity.path === root ? "* " : "  "
    lines.push(`${mark}${entity.path}${entity.type && entity.type !== "doc" ? `  (${entity.type})` : ""}`)
  }
  if (root) lines.push("", "* = 主文档（编译入口）")
  return lines.join("\n")
}

function fmtRead(out, path) {
  const content = typeof out?.content === "string" ? out.content : ""
  const count = content === "" ? 0 : content.split("\n").length
  return [
    `path=${path} · ${count} 行 · 换行 ${out?.newline || "?"}${out?.trackChangesActive ? " · track changes 开着" : ""}`,
    `revision=${out?.revision || "(无)"}`,
    "────────",
    content,
  ].join("\n")
}

function fmtWrite(out, path, { edits } = {}) {
  const what = edits ? `应用了 ${edits} 处替换` : "整体替换"
  const mode = out?.writeMode ? ` · ${out.writeMode}` : ""
  const note = out?.unchanged ? "（内容没变化，什么都没写）" : ""
  return [
    `${path} 已写入（${what}${mode}）${note}`,
    `revision=${out?.revision || "(无)"}`,
    "继续改就用这个新 revision；要看版面跑 overleaf_compile。",
  ].join("\n")
}

function fmtCompile(result, projectRef, downloadTo) {
  const build = result?.compile ?? result ?? {}
  const summary = build.summary || {}
  const stats = build.stats || {}
  const ok = summary.status === "success"
  const pages = Number.isFinite(summary.pageCount) ? ` · ${summary.pageCount} 页` : ""
  const errors = Array.isArray(summary.errors) ? summary.errors : []
  const warnings = Array.isArray(summary.warnings) ? summary.warnings : []
  const errorCount = Number.isFinite(summary.errorCount) ? summary.errorCount : errors.length
  const warningCount = Number.isFinite(summary.warningCount) ? summary.warningCount : warnings.length

  const lines = [
    `${ok ? "编译成功" : "编译失败"}${pages} · ${errorCount} error / ${warningCount} warning` +
      `${stats["latex-runs"] ? ` · ${stats["latex-runs"]} 次 latex 运行` : ""}`,
    `项目 ${projectRef} · 主文档 ${build.rootFilePath || "?"}${build.buildId ? ` · build ${build.buildId}` : ""}`,
  ]

  const shown = errors.slice(0, 12)
  if (shown.length) {
    lines.push("", "错误：")
    for (const item of shown) lines.push(`- ${describeDiagnostic(item)}`)
    if (errors.length > shown.length) lines.push(`…另有 ${errors.length - shown.length} 条，用 overleaf_log 看。`)
  }
  const warnShown = warnings.slice(0, 6)
  if (warnShown.length) {
    lines.push("", "警告：")
    for (const item of warnShown) lines.push(`- ${describeDiagnostic(item)}`)
    if (warnings.length > warnShown.length) lines.push(`…另有 ${warnings.length - warnShown.length} 条。`)
  }
  if (!build.summary?.logRead && ok) lines.push("", "注意：这次没读到日志，编译「干净」这个判断不完整。")

  if (result?.download?.localPath) lines.push("", `PDF 已保存到 ${result.download.localPath}（${kb(result.download.sizeBytes)}）`)
  else if (downloadTo) lines.push("", `PDF 没有落盘（要写 ${downloadTo}），看上面的错误。`)

  if (build.buildRef) lines.push("", "看完整日志：overleaf_log（默认读这一次编译；想读更早的构建就带 buildRef）。")
  return lines.join("\n")
}

function describeDiagnostic(entry) {
  if (!entry || typeof entry !== "object") return String(entry)
  const where = [entry.file || entry.path || entry.filePath, entry.line].filter((value) => value !== undefined && value !== "").join(":")
  const message = entry.message || entry.text || entry.raw || ""
  const severity = entry.severity && entry.severity !== "error" ? `${entry.severity} ` : ""
  if (where && message) return `${where}: ${severity}${message}`
  if (message) return `${severity}${message}`
  return JSON.stringify(entry)
}

function fmtLog(out, projectRef) {
  const lines = Array.isArray(out?.errorLines) ? out.errorLines : []
  const log = typeof out?.log === "string" ? out.log : ""
  if (lines.length) {
    return [`${projectRef} · 日志里的错误（${lines.length} 行${out?.truncated ? "，已截断" : ""}）：`, ...lines.map((line) => `- ${line}`)].join("\n")
  }
  if (!log.trim()) return `${projectRef} · 这份日志里没有 LaTeX 错误。`
  return [`${projectRef} · ${out?.file || "日志"} 尾部${out?.truncated ? "（已截断）" : ""}：`, log].join("\n")
}

function fmtSearch(out, query) {
  const matches = Array.isArray(out?.matches) ? out.matches : []
  if (!matches.length) return `没有找到「${query}」。`
  const lines = [
    `「${query}」命中 ${out.totalMatches ?? matches.length} 处` +
      `${matches.length < (out.totalMatches ?? matches.length) ? `（这里列 ${matches.length} 处）` : ""}` +
      ` · 扫了 ${out.filesSearched ?? "?"} 个文件${out.truncated ? " · 结果已截断" : ""}`,
    "",
  ]
  for (const match of matches) lines.push(`${match.filePath}:${match.line}:${match.column}  ${String(match.preview || "").trim()}`)
  return lines.join("\n")
}

function fmtComments(out, projectRef) {
  const threads = Array.isArray(out?.threads) ? out.threads : []
  if (!threads.length) return `${projectRef} · 没有审阅评论${out?.positionsUnavailable ? "（位置索引暂不可用，只列了内容）" : ""}。`
  const lines = [`${projectRef} · ${threads.length} 条审阅评论：`]
  for (const thread of threads) {
    const status = thread.status ? `[${thread.status}]` : ""
    const first = Array.isArray(thread.messages) ? thread.messages[0] : undefined
    const author = first?.author?.displayName || ""
    lines.push(`- ${status} ${author ? `· ${author}` : ""}`.trim())
    if (first?.content) lines.push(`  ${String(first.content).replace(/\s+/g, " ").slice(0, 200)}`)
  }
  return lines.join("\n")
}

function fmtStatus(out, projectRef) {
  if (!out?.authenticated) {
    return [
      "还没登录 Overleaf（或会话已过期）。",
      `把浏览器里的 overleaf_session2 存进 ${pluginHome()}/session.txt，一行就够：`,
      "  overleaf_session2=<值>",
    ].join("\n")
  }
  const lines = [
    `已登录 Overleaf · ${out.baseUrl || DEFAULT_BASE_URL}`,
    `用户 ${out.userId || "?"} · ${out.projectCount ?? "?"} 个项目` +
      `${out.sessionExpiresAt ? ` · 会话有效到 ${stamp(out.sessionExpiresAt)}` : ""}`,
  ]
  if (projectRef) lines.push(`本次指定的项目：${projectRef}`)
  lines.push("", "会话一般 5 天滑动过期；插件每次请求都会把刷新后的 cookie 写回 jar。")
  return lines.join("\n")
}

function fmtDownload(out, path) {
  return `已保存 ${path} → ${out?.localPath || "?"}（${kb(out?.sizeBytes)}）`
}

// ---- 工具 --------------------------------------------------------------------

const PROJECT = { type: "string", description: "项目 id（24 位十六进制），或项目名（如 resume）" }
const PATH = { type: "string", description: "项目内路径，用 / 分隔，例如 main.tex" }

/** 把底层异常翻译成 agent 能照做的说明，并把 code 留在 message 里。 */
async function guard(task) {
  try {
    return await task()
  } catch (error) {
    const code = error?.code || "REMOTE_ERROR"
    const hint = hintOf(code)
    const detail = error instanceof Error ? error.message : String(error)
    const message = [hint, detail].filter(Boolean).join("\n")
    const wrapped = new Error(message)
    wrapped.code = code
    throw wrapped
  }
}

export const OverleafPlugin = async () => {
  // 加载时不发请求：证书/网络问题不该拖慢 magpie 启动，第一次工具调用报的
  // 错也更具体（overleaf_status 会说清楚缺什么）。
  return {
    tool: {
      status: {
        description:
          "检查 Overleaf 会话是否还活着：是否已登录、会话什么时候过期、账号下有几个项目。" +
          "任何工具报「会话无效」时先跑这个，别急着重试。",
        args: { type: "object", properties: { project: { ...PROJECT, description: "可选：顺带确认某个项目能不能访问" } } },
        async execute(args) {
          return await guard(async () => {
            const project = args?.project ? labelOf(await resolveProject(args.project)) : ""
            return fmtStatus(await getClient().authStatus(), project)
          })
        },
      },

      projects: {
        description: "列出 Overleaf 账号里的项目（名称、id、权限、更新时间）。找简历这类项目的 id 就用它。",
        args: {
          type: "object",
          properties: {
            query: { type: "string", description: "按名称搜（子串）" },
            limit: { type: "number", description: "最多返回几个，默认 50" },
            includeArchived: { type: "boolean", description: "连归档项目一起列" },
            includeTrashed: { type: "boolean", description: "连回收站里的项目一起列" },
          },
        },
        async execute(args) {
          return await guard(async () => {
            const out = await getClient().listProjects({
              query: args?.query,
              limit: Number(args?.limit) || 50,
              includeArchived: Boolean(args?.includeArchived),
              includeTrashed: Boolean(args?.includeTrashed),
            })
            return fmtProjects(out, args?.query)
          })
        },
      },

      tree: {
        description: "读项目的文件树、主文档（编译入口）、编译器和你的权限。改稿前先看这个，确认路径。",
        args: { type: "object", properties: { project: PROJECT }, required: ["project"] },
        async execute(args) {
          return await guard(async () => {
            const project = await resolveProject(args?.project)
            return fmtTree(await getClient().tree(project.id), labelOf(project))
          })
        },
      },

      read: {
        description:
          "读项目里的一个文本文件（.tex/.cls/.bib 等），返回全文和 revision。" +
          "revision 是写回时的凭据：读完别丢，改的时候要原样传给 overleaf_edit / overleaf_write。",
        args: { type: "object", properties: { project: PROJECT, path: PATH }, required: ["project", "path"] },
        async execute(args) {
          return await guard(async () => {
            const project = await resolveProject(args?.project)
            const path = requirePath(args?.path)
            return fmtRead(await getClient().readFile(project.id, path), path)
          })
        },
      },

      edit: {
        description:
          "在一份文档上做定点替换：每处给 oldText（必须在文中只出现一次）和 newText，一次最多 100 处。" +
          "这是改简历的常用方式——不用重写全文。必须带 read 拿到的 revision；文档被别人改过会拒绝，不会静默覆盖。",
        args: {
          type: "object",
          properties: {
            project: PROJECT,
            path: PATH,
            revision: { type: "string", description: "overleaf_read 返回的 revision" },
            edits: {
              type: "array",
              description: "替换列表，按顺序应用",
              items: {
                type: "object",
                properties: {
                  oldText: { type: "string", description: "要被替换的文字，必须在文中恰好出现一次" },
                  newText: { type: "string", description: "替换成什么；空串等于删除" },
                },
                required: ["oldText", "newText"],
              },
            },
            tracked: { type: "boolean", description: "true 则记为 track changes（网页端能看到建议修改）" },
          },
          required: ["project", "path", "revision", "edits"],
        },
        async execute(args) {
          return await guard(async () => {
            const project = await resolveProject(args?.project)
            const path = requirePath(args?.path)
            const revision = String(args?.revision || "").trim()
            if (!revision) throw new OverleafError("INVALID_ARGUMENT", "要先 overleaf_read 拿 revision，再带着它改（否则可能是覆盖别人的修改）。")
            const edits = Array.isArray(args?.edits) ? args.edits : []
            if (edits.length === 0) throw new OverleafError("INVALID_ARGUMENT", "edits 不能为空：至少一处 {oldText,newText}。")
            if (edits.length > 100) throw new OverleafError("INVALID_ARGUMENT", "一次最多 100 处替换，分几次改。")
            const out = await getClient().writeFile(project.id, path, revision, { edits, tracked: Boolean(args?.tracked) })
            return fmtWrite(out, path, { edits: edits.length })
          })
        },
      },

      write: {
        description:
          "用新内容整体替换一份文档（revision 校验）。小改动优先用 overleaf_edit；整篇重写（比如换掉整段经历）才用它。",
        args: {
          type: "object",
          properties: {
            project: PROJECT,
            path: PATH,
            revision: { type: "string", description: "overleaf_read 返回的 revision" },
            content: { type: "string", description: "完整的新内容（整篇）" },
            tracked: { type: "boolean", description: "true 则记为 track changes" },
          },
          required: ["project", "path", "revision", "content"],
        },
        async execute(args) {
          return await guard(async () => {
            const project = await resolveProject(args?.project)
            const path = requirePath(args?.path)
            const revision = String(args?.revision || "").trim()
            if (!revision) throw new OverleafError("INVALID_ARGUMENT", "要先 overleaf_read 拿 revision，再带着它写。")
            if (typeof args?.content !== "string") throw new OverleafError("INVALID_ARGUMENT", "content 要是完整的新内容（字符串）。")
            const out = await getClient().writeFile(project.id, path, revision, { content: args.content, tracked: Boolean(args?.tracked) })
            return fmtWrite(out, path)
          })
        },
      },

      search: {
        description: "在项目的所有文档里搜一段字面文字，返回 文件:行:列 和上下文。找某句话在哪儿、改稿前定位都用它。",
        args: {
          type: "object",
          properties: {
            project: PROJECT,
            query: { type: "string", description: "要搜的字面文字（不是正则）" },
            path: { type: "string", description: "只搜某个文件" },
            limit: { type: "number", description: "最多返回多少条，默认 20" },
            caseSensitive: { type: "boolean", description: "区分大小写（默认不区分）" },
          },
          required: ["project", "query"],
        },
        async execute(args) {
          return await guard(async () => {
            const project = await resolveProject(args?.project)
            const out = await getClient().search(project.id, String(args?.query ?? ""), {
              path: args?.path ? normalizePath(args.path) : "",
              limit: Number(args?.limit) || 20,
              caseSensitive: Boolean(args?.caseSensitive),
            })
            return fmtSearch(out, args?.query)
          })
        },
      },

      compile: {
        description:
          "编译项目（默认用项目设置里的主文档），返回页数、错误数、错误列表。" +
          "给 downloadTo 就顺手把 PDF 存到本地（绝对路径）。编译会真的跑 LaTeX，通常十几秒到半分钟。",
        args: {
          type: "object",
          properties: {
            project: PROJECT,
            root: { type: "string", description: "临时换个主文档（项目内路径），不填就用项目设置" },
            downloadTo: { type: "string", description: "把 PDF 写到这个本地绝对路径" },
            draft: { type: "boolean", description: "草稿模式：跳过图片处理，快一些" },
            stopOnFirstError: { type: "boolean", description: "第一个错误就停" },
          },
          required: ["project"],
        },
        async execute(args) {
          return await guard(async () => {
            const project = await resolveProject(args?.project)
            const downloadTo = String(args?.downloadTo || "").trim()
            const build = await getClient().compile(project.id, {
              root: args?.root ? normalizePath(args.root) : undefined,
              draft: Boolean(args?.draft),
              stopOnFirstError: Boolean(args?.stopOnFirstError),
              timeoutMs: Math.min(COMPILE_TIMEOUT_MS, MAX_TIMEOUT_MS),
            })
            if (build.buildRef) lastBuilds.set(project.id, { buildRef: build.buildRef, buildId: build.buildId, at: Date.now() })
            let download
            if (downloadTo && build.buildRef) {
              try {
                download = await getClient().saveBuildOutput(build.buildRef, downloadTo)
              } catch (error) {
                // PDF 没落盘不该盖掉编译结果本身：把原因写进结果，其余照报。
                download = { error: error?.message || String(error) }
              }
            }
            return fmtCompile({ ...build, download }, labelOf(project), downloadTo) + (download?.error ? `\n（PDF 没写成：${download.error}）` : "")
          })
        },
      },

      log: {
        description:
          "读某次编译的 LaTeX 日志（不重新编译）。默认只给错误行；errorsOnly=false 看尾部全文。" +
          "不带 buildRef 就读上一次 overleaf_compile 那份。",
        args: {
          type: "object",
          properties: {
            project: PROJECT,
            buildRef: { type: "string", description: "可省略：默认读上一次 overleaf_compile 的构建" },
            errorsOnly: { type: "boolean", description: "只要错误行，默认 true" },
            tail: { type: "number", description: "只取最后几行日志，默认 200" },
          },
          required: ["project"],
        },
        async execute(args) {
          return await guard(async () => {
            const project = await resolveProject(args?.project)
            const explicit = String(args?.buildRef || "").trim()
            const remembered = lastBuilds.get(project.id)
            const buildRef = explicit || remembered?.buildRef || ""
            if (!buildRef) {
              throw new OverleafError("INVALID_ARGUMENT", "还不知道要看哪次构建：先跑一次 overleaf_compile，或者显式给 buildRef。")
            }
            const out = await getClient().compileLog(buildRef, {
              errorsOnly: args?.errorsOnly !== false,
              tail: Number(args?.tail) || 200,
            })
            return fmtLog(out, labelOf(project))
          })
        },
      },

      download: {
        description: "把项目里的一个文件（文档或二进制，比如 pdf/图片）存到本地磁盘。",
        args: {
          type: "object",
          properties: {
            project: PROJECT,
            path: PATH,
            to: { type: "string", description: "本地绝对路径" },
            overwrite: { type: "boolean", description: "允许覆盖已存在的本地文件" },
          },
          required: ["project", "path", "to"],
        },
        async execute(args) {
          return await guard(async () => {
            const project = await resolveProject(args?.project)
            const path = requirePath(args?.path)
            const to = String(args?.to || "").trim()
            if (!to) throw new OverleafError("INVALID_ARGUMENT", "要给本地绝对路径（to）。")
            return fmtDownload(await getClient().downloadFile(project.id, path, to, { overwrite: Boolean(args?.overwrite) }), path)
          })
        },
      },

      comments: {
        description: "列项目里的审阅评论（谁提了什么）。别人给你简历留了意见时用它。",
        args: {
          type: "object",
          properties: {
            project: PROJECT,
            status: { type: "string", description: "open | resolved | all，默认 open" },
          },
          required: ["project"],
        },
        async execute(args) {
          return await guard(async () => {
            const project = await resolveProject(args?.project)
            const out = await getClient().comments(project.id, { status: String(args?.status || "open") })
            return fmtComments(out, labelOf(project))
          })
        },
      },
    },
  }
}

export const _internal = {
  getClient,
  resetClient,
  // 测试用：换掉进程里的客户端，不碰网络。
  setClient: (fake) => {
    client = fake
  },
  resolveProject,
  loadAuth,
  authSources,
  pluginHome,
  normalizePath,
  labelOf,
  hintOf,
  HINTS,
  fmtProjects,
  fmtTree,
  fmtRead,
  fmtWrite,
  fmtCompile,
  fmtLog,
  fmtSearch,
  fmtComments,
  fmtStatus,
  fmtDownload,
  describeDiagnostic,
  OverleafError,
}