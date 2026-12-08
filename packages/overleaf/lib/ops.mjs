// The operations the tools expose, in the shapes the CLI used to answer with —
// so the formatting layer above is unchanged, and everything below is one
// in-process client: HTTP for the browser routes, a socket for the editor.
import { randomUUID } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { OverleafError, retryable } from "./errors.mjs"
import { HttpClient } from "./http.mjs"
import { ProjectSession } from "./project.mjs"
import { emptySummary, errorLines as pickErrorLines, parseLatexLog } from "./logparse.mjs"
import { applyEdits, applyOperation, buildOperation, buildRevision, hashOf, parseRevision, assertRevisionCurrent } from "./ot.mjs"

const SESSION_IDLE_MS = 60_000
const MAX_SEARCH_FILES = 60
const COMPILE_TIMEOUT_MS = 45_000
const OUTPUT_TIMEOUT_MS = 30_000

const encodeRef = (payload) =>
  Buffer.from(JSON.stringify(payload), "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

const decodeRef = (token) => {
  try {
    return JSON.parse(Buffer.from(String(token).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"))
  } catch {
    throw new OverleafError("INVALID_ARGUMENT", "buildRef 格式不对：重新编译一次，或带上正确的 buildRef。")
  }
}

const samePath = (a, b) => a.replace(/^\/+/, "") === b.replace(/^\/+/, "")

export class OverleafClient {
  #http
  #sessions = new Map()

  constructor({ baseUrl = "https://www.overleaf.com", jar, timeoutMs = 30_000, fetcher } = {}) {
    this.#http = new HttpClient({ baseUrl, jar, timeoutMs, fetcher })
  }

  get http() {
    return this.#http
  }

  get baseUrl() {
    return this.#http.baseUrl
  }

  /**
   * A project session is reused for a minute, so tree → read → write costs one
   * handshake. An unused socket is closed on its own timer: a magpie that is
   * idle overnight should not look like a collaborator who is still online.
   */
  async session(projectId) {
    const cached = this.#sessions.get(projectId)
    if (cached?.pending) return await cached.pending
    if (cached?.session && !cached.session.closed) {
      this.#touch(projectId, cached)
      return cached.session
    }
    if (cached?.session) this.#drop(projectId)
    const pending = ProjectSession.open({ http: this.#http, projectId })
      .then((session) => {
        const record = { session, at: Date.now() }
        this.#sessions.set(projectId, record)
        this.#touch(projectId, record)
        return session
      })
      .catch((error) => {
        this.#sessions.delete(projectId)
        throw error
      })
    this.#sessions.set(projectId, { pending, at: Date.now() })
    return await pending
  }

  #touch(projectId, record) {
    record.at = Date.now()
    clearTimeout(record.timer)
    record.timer = setTimeout(() => {
      if (this.#sessions.get(projectId) === record) this.#drop(projectId)
    }, SESSION_IDLE_MS)
    // An idle socket must not be a reason for the host process to stay alive.
    record.timer.unref?.()
  }

  #drop(projectId) {
    const record = this.#sessions.get(projectId)
    clearTimeout(record?.timer)
    this.#sessions.delete(projectId)
    try {
      record?.session?.close()
    } catch {}
  }

  async #withSession(projectId, task) {
    const session = await this.session(projectId)
    try {
      return await session.run(() => task(session))
    } catch (error) {
      if (session.closed || (error instanceof OverleafError && error.retryable)) this.#drop(projectId)
      throw error
    }
  }

  closeAll() {
    for (const projectId of [...this.#sessions.keys()]) this.#drop(projectId)
  }

  // ---- account ----------------------------------------------------------------

  async authStatus() {
    await this.#http.bootstrap()
    const projects = await this.#http.postJson("/api/project", {})
    return {
      authenticated: true,
      baseUrl: this.#http.baseUrl,
      userId: this.#http.userId,
      projectCount: Number(projects?.totalSize) || (Array.isArray(projects?.projects) ? projects.projects.length : 0),
      sessionExpiresAt: this.#http.jar.expiryOf("overleaf_session2")
        ? new Date(this.#http.jar.expiryOf("overleaf_session2")).toISOString()
        : undefined,
    }
  }

  async listProjects({ query = "", limit = 50, includeArchived = false, includeTrashed = false } = {}) {
    const body = await this.#http.postJson("/api/project", {})
    const all = (Array.isArray(body?.projects) ? body.projects : []).map((project) => ({
      id: project.id || project._id,
      name: project.name,
      accessLevel: project.accessLevel,
      lastUpdated: project.lastUpdated,
      archived: Boolean(project.archived),
      trashed: Boolean(project.trashed),
    }))
    const needle = String(query || "").toLowerCase()
    const matched = all
      .filter((project) => includeArchived || !project.archived)
      .filter((project) => includeTrashed || !project.trashed)
      .filter((project) => !needle || project.name.toLowerCase().includes(needle))
      .sort((left, right) => String(right.lastUpdated || "").localeCompare(String(left.lastUpdated || "")) || left.name.localeCompare(right.name))
    return {
      projects: matched.slice(0, Math.max(1, Math.min(limit, 200))),
      totalMatched: matched.length,
      totalProjects: Number(body?.totalSize) || all.length,
    }
  }

  // ---- one project ------------------------------------------------------------

  async tree(projectId) {
    return await this.#withSession(projectId, async (session) => ({
      entities: session.tree,
      rootDocPath: session.rootDocPath,
      compiler: session.compiler,
      imageName: session.imageName,
      trackChangesActive: session.trackChangesActive,
      permissionsLevel: session.permissionsLevel,
    }))
  }

  async readFile(projectId, path) {
    return await this.#withSession(projectId, async (session) => {
      const entity = this.#resolve(session, path, "doc")
      return await session.withDocument(entity.id, async (snapshot) => ({
        content: snapshot.content,
        revision: buildRevision({
          projectId,
          docId: snapshot.docId,
          version: snapshot.version,
          content: snapshot.content,
          trackChangesActive: session.trackChangesActive,
        }),
        newline: snapshot.content.includes("\r") ? "CRLF" : "LF",
        protocol: "sharejs",
        trackChangesActive: session.trackChangesActive,
        writeMode: session.canEdit ? "untracked" : "read-only",
      }))
    })
  }

  /**
   * Writes one document: either a whole new body or a list of replacements.
   * The revision is checked against the snapshot the socket just joined, so a
   * document that moved on since the read is refused instead of overwritten.
   */
  async writeFile(projectId, path, revision, { content, edits, tracked = false } = {}) {
    const parsed = parseRevision(revision)
    return await this.#withSession(projectId, async (session) => {
      const entity = this.#resolve(session, path, "doc")
      return await session.withDocument(entity.id, async (snapshot) => {
        assertRevisionCurrent(parsed, snapshot, projectId)
        const before = snapshot.content
        const after = edits ? applyEdits(before, edits) : String(content ?? "")
        const operation = buildOperation(before, after)
        if (operation.length === 0) {
          return {
            revision: buildRevision({ projectId, docId: entity.id, version: snapshot.version, content: after, trackChangesActive: session.trackChangesActive }),
            protocol: "sharejs",
            trackChangesActive: session.trackChangesActive,
            writeMode: tracked ? "tracked" : "untracked",
            unchanged: true,
          }
        }
        // Checked locally first: an operation that does not reproduce the target
        // text must never reach the document.
        if (applyOperation(before, operation) !== after) {
          throw new OverleafError("PROTOCOL_UNSUPPORTED", "内部错误：生成的 OT 操作和目的一致，已中止（没有写任何东西）。")
        }
        const update = {
          doc: entity.id,
          v: snapshot.version,
          op: operation,
          ...(tracked ? { meta: { tc: randomUUID() } } : {}),
        }
        await session.applyUpdate(entity.id, update)
        return {
          revision: buildRevision({
            projectId,
            docId: entity.id,
            version: snapshot.version + 1,
            content: after,
            trackChangesActive: session.trackChangesActive,
          }),
          protocol: "sharejs",
          trackChangesActive: session.trackChangesActive,
          writeMode: tracked ? "tracked" : "untracked",
          changed: operation.length,
        }
      })
    })
  }

  async search(projectId, query, { path = "", limit = 20, caseSensitive = false } = {}) {
    const needle = String(query ?? "")
    if (!needle) throw new OverleafError("INVALID_ARGUMENT", "要给要搜的文字。")
    const matches = []
    let totalMatches = 0
    let filesSearched = 0
    let truncated = false

    await this.#withSession(projectId, async (session) => {
      const docs = session.tree.filter((entity) => entity.type === "doc")
      const scoped = path ? docs.filter((entity) => samePath(entity.path, path)) : docs
      for (const entity of scoped.slice(0, MAX_SEARCH_FILES)) {
        await session.withDocument(entity.id, async (snapshot) => {
          filesSearched += 1
          const haystack = caseSensitive ? snapshot.content : snapshot.content.toLowerCase()
          const wanted = caseSensitive ? needle : needle.toLowerCase()
          let from = 0
          for (;;) {
            const at = haystack.indexOf(wanted, from)
            if (at < 0) break
            totalMatches += 1
            if (matches.length < limit) {
              const before = snapshot.content.slice(0, at)
              const line = before.split("\n").length
              const column = at - before.lastIndexOf("\n")
              const lineText = snapshot.content.split("\n")[line - 1] ?? ""
              matches.push({ filePath: entity.path, line, column, preview: lineText.trim().slice(0, 200) })
            } else {
              // Keep counting so "命中 N 处" is the real number, not the listed one.
              truncated = true
            }
            from = at + Math.max(1, wanted.length)
          }
        })
      }
    })

    return { matches, totalMatches, truncated, filesSearched, binaryFilesSkipped: 0 }
  }

  // ---- compiling --------------------------------------------------------------

  async compile(projectId, { path, root, draft = false, stopOnFirstError = false, timeoutMs = COMPILE_TIMEOUT_MS } = {}) {
    return await this.#withSession(projectId, async (session) => {
      const rootEntity = root ? this.#resolve(session, root, "doc") : { id: session.rootDocId, path: session.rootDocPath }
      if (!rootEntity.id) {
        throw new OverleafError("INVALID_ARGUMENT", "这个项目没有设置主文档，用 root 参数指定一个（例如 main.tex）。")
      }
      const body = await this.#http.postJson(
        `/project/${encodeURIComponent(projectId)}/compile?file_line_errors=true`,
        {
          rootDoc_id: rootEntity.id,
          rootResourcePath: rootEntity.path,
          check: "silent",
          incrementalCompilesEnabled: true,
          editorId: randomUUID(),
          ...(draft ? { draft: true } : {}),
          ...(stopOnFirstError ? { stopOnFirstError: true } : {}),
        },
        { timeoutMs },
      )

      const files = Array.isArray(body?.outputFiles) ? body.outputFiles : []
      const buildId = files.find((file) => file.build)?.build
      const record = buildId ? { projectId, buildId, clsiServerId: body.clsiServerId, userId: this.#http.userId } : undefined
      const summary = { ...emptySummary(), status: body?.status }
      if (record && files.some((file) => file.path === "output.log")) {
        try {
          const parsed = parseLatexLog(await this.#buildText(record, "output.log"))
          Object.assign(summary, parsed, { status: body.status, logRead: true })
        } catch {
          summary.logRead = false
        }
      }
      summary.pdfProduced = files.some((file) => file.path === "output.pdf")
      summary.builtCleanly = summary.pdfProduced && summary.logRead === true && (summary.errorCount || 0) === 0
      summary.pdfSizeBytes = summary.pdfSizeBytes ?? files.find((file) => file.path === "output.pdf")?.size

      if (body?.status === "timedout") {
        throw new OverleafError("COMPILE_TIMEOUT", "Overleaf 说这次编译超时了（免费账号有编译时间上限）。用 draft 或减少内容再试。", {
          retryable: true,
        })
      }
      if (body?.status === "server-error" || body?.status === "unavailable") {
        throw retryable("COMPILE_UNAVAILABLE", `Overleaf 的编译服务暂时不可用（${body.status}）。`)
      }

      return {
        status: body?.status,
        outputFiles: files,
        stats: body?.stats,
        buildId,
        clsiServerId: body?.clsiServerId,
        rootFilePath: rootEntity.path,
        buildRef: record ? encodeRef(record) : undefined,
        summary,
      }
    })
  }

  async #buildText(record, file) {
    const encoded = String(file)
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/")
    const user = record.userId ? `/user/${encodeURIComponent(record.userId)}` : ""
    const query = record.clsiServerId ? `?clsiserverid=${encodeURIComponent(record.clsiServerId)}` : ""
    const path = `/project/${encodeURIComponent(record.projectId)}${user}/build/${encodeURIComponent(record.buildId)}/output/${encoded}${query}`
    return await this.#http.getText(path, { timeoutMs: OUTPUT_TIMEOUT_MS })
  }

  async #buildBytes(record, file) {
    const encoded = String(file)
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/")
    const user = record.userId ? `/user/${encodeURIComponent(record.userId)}` : ""
    const query = record.clsiServerId ? `?clsiserverid=${encodeURIComponent(record.clsiServerId)}` : ""
    const path = `/project/${encodeURIComponent(record.projectId)}${user}/build/${encodeURIComponent(record.buildId)}/output/${encoded}${query}`
    return await this.#http.getBytes(path, { timeoutMs: OUTPUT_TIMEOUT_MS })
  }

  /** Saves a build's PDF (or another output) next to the caller. */
  async saveBuildOutput(buildRef, localPath, file = "output.pdf") {
    const record = decodeRef(buildRef)
    if (!record.projectId || !record.buildId) {
      throw new OverleafError("INVALID_ARGUMENT", "buildRef 不完整：重新编译一次。")
    }
    const bytes = await this.#buildBytes(record, file)
    if (file.endsWith(".pdf") && bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw new OverleafError("PROTOCOL_UNSUPPORTED", "Overleaf 这次没给 PDF；什么都没写。")
    }
    mkdirSync(dirname(localPath), { recursive: true })
    writeFileSync(localPath, bytes, { mode: 0o644 })
    return { localPath, file, sizeBytes: bytes.length, buildId: record.buildId }
  }

  async compileLog(buildRef, { errorsOnly = true, tail = 200 } = {}) {
    const record = decodeRef(buildRef)
    const log = await this.#buildText(record, "output.log")
    const lines = log.split(/\r?\n/u)
    const kept = tail > 0 ? lines.slice(-Math.max(1, tail)) : lines
    const text = kept.join("\n")
    return {
      buildId: record.buildId,
      file: "output.log",
      log: errorsOnly ? "" : text,
      truncated: kept.length < lines.length,
      errorLines: errorsOnly ? pickErrorLines(text, { tail }) : pickErrorLines(text, { tail }),
    }
  }

  // ---- files and comments -----------------------------------------------------

  async downloadFile(projectId, path, localPath, { overwrite = false } = {}) {
    return await this.#withSession(projectId, async (session) => {
      const entity = this.#resolve(session, path)
      const route =
        entity.type === "doc"
          ? `/Project/${encodeURIComponent(projectId)}/doc/${encodeURIComponent(entity.id)}/download`
          : `/Project/${encodeURIComponent(projectId)}/file/${encodeURIComponent(entity.id)}`
      const bytes = await this.#http.getBytes(route)
      mkdirSync(dirname(localPath), { recursive: true })
      try {
        writeFileSync(localPath, bytes, { flag: overwrite ? "w" : "wx", mode: 0o644 })
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new OverleafError("INVALID_ARGUMENT", `本地已有 ${localPath}，要覆盖就带 overwrite: true。`)
        }
        throw error
      }
      return { localPath, sizeBytes: bytes.length, file: entity.path }
    })
  }

  async comments(projectId, { status = "open" } = {}) {
    const threads = await this.#http.getJson(`/project/${encodeURIComponent(projectId)}/threads`)
    const listed = []
    for (const [id, thread] of Object.entries(threads || {})) {
      const resolved = thread?.resolved === true
      const state = resolved ? "resolved" : "open"
      if (status !== "all" && state !== status) continue
      listed.push({
        id,
        status: state,
        unlocated: true,
        messages: (thread?.messages || []).map((message) => ({
          content: typeof message?.content === "string" ? message.content : "",
          author: message?.user ? { id: message.user._id, displayName: [message.user.first_name, message.user.last_name].filter(Boolean).join(" ") } : null,
          timestamp: message?.timestamp,
        })),
      })
    }
    // Positions need the ranges index and a document join per thread; the
    // comment itself is still worth listing when that is unavailable.
    return { threads: listed, positionsUnavailable: listed.length > 0 }
  }

  // ---- helpers ----------------------------------------------------------------

  #resolve(session, path, expect) {
    const wanted = String(path || "").replace(/^\/+/, "")
    const entity = session.tree.find((candidate) => samePath(candidate.path, wanted))
    if (!entity) {
      const names = session.tree.map((candidate) => candidate.path).slice(0, 30).join(", ")
      throw new OverleafError("NOT_FOUND", `项目里没有 ${wanted}。现有文件：${names}`)
    }
    if (expect && entity.type !== expect) {
      throw new OverleafError("INVALID_ARGUMENT", `${entity.path} 不是文本文件（类型 ${entity.type}）。`)
    }
    return entity
  }
}
