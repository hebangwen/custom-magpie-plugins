// One joined project: the socket, the file tree it announced, and the two
// document operations the tools need — read (joinDoc/leaveDoc) and write
// (applyOtUpdate, confirmed by the server echoing the new version).
import { OverleafError, retryable } from "./errors.mjs"
import { openSocket } from "./socketio.mjs"

/** Overleaf sends each ShareJS line as the latin1 string of its UTF-8 bytes. */
function decodeLegacyLine(line) {
  if (/[\u0100-\u{10FFFF}]/u.test(line)) return line
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(line, "latin1"))
  } catch {
    return line
  }
}

const normalizeLf = (text) => String(text).replace(/\r\n/g, "\n")

/** Flattens Overleaf's nested rootFolder into {id, name, path, type} rows. */
function flatten(folder, prefix = "", out = []) {
  const path = prefix ? `${prefix}/${folder.name}` : ""
  for (const doc of folder.docs || []) out.push({ id: doc._id, name: doc.name, path: joinPath(path, doc.name), type: "doc" })
  for (const file of folder.fileRefs || []) out.push({ id: file._id, name: file.name, path: joinPath(path, file.name), type: "file" })
  for (const nested of folder.folders || []) flatten(nested, joinPath(path, nested.name), out)
  return out
}

function joinPath(prefix, name) {
  return prefix ? `${prefix}/${name}` : name
}

/** joinProject's trackChangesState may be a boolean or a per-user map. */
function trackChangesActive(state, userId) {
  if (state === true) return true
  if (!state || typeof state === "boolean") return false
  if (userId) return state[userId] === true
  return state.__guests__ === true
}

const PERMITTED_EDIT = new Set(["owner", "readAndWrite"])

export class ProjectSession {
  constructor({ http, projectId, peer, join }) {
    this.http = http
    this.projectId = projectId
    this.peer = peer
    this.project = join.project
    this.permissionsLevel = join.permissionsLevel
    this.protocolVersion = join.protocolVersion
    this.trackChangesActive = trackChangesActive(join.project?.trackChangesState, http.userId)
    this.closed = false
    this.queue = Promise.resolve()

    peer.once("disconnect", () => {
      this.closed = true
    })
  }

  /** Opens the socket and waits for Overleaf to announce the project. */
  static async open({ http, projectId, timeoutMs = 20_000 }) {
    const { peer } = await openSocket({ http, projectId, timeoutMs })
    // The handshake's projectId only routes the socket; the join itself is this
    // event, and its answer carries the tree the tools work from.
    peer.sendEvent("joinProject", [{ project_id: projectId }])
    const join = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        peer.close()
        reject(new OverleafError("TIMEOUT", "等 Overleaf 发来项目信息超时了。", { retryable: true }))
      }, timeoutMs)
      peer.once("joinProjectResponse", (payload) => {
        clearTimeout(timer)
        resolve(payload)
      })
      peer.once("connectionRejected", (payload) => {
        clearTimeout(timer)
        peer.close()
        reject(rejectionError(payload))
      })
      peer.once("error", (error) => {
        clearTimeout(timer)
        peer.close()
        reject(error)
      })
      peer.once("disconnect", () => {
        clearTimeout(timer)
        peer.close()
        reject(retryable("REMOTE_ERROR", "socket 在项目信息到达之前就断开了。"))
      })
    })

    if (!join || typeof join !== "object" || !join.project) {
      peer.close()
      throw new OverleafError("PROTOCOL_UNSUPPORTED", "joinProject 的回复里没有项目。")
    }
    if (join.project._id && join.project._id !== projectId) {
      peer.close()
      throw new OverleafError("PROTOCOL_UNSUPPORTED", "joinProject 回的是另一个项目。")
    }
    return new ProjectSession({ http, projectId, peer, join })
  }

  get tree() {
    return flatten(this.project.rootFolder?.[0] || { folders: [], docs: [], fileRefs: [] })
  }

  get rootDocId() {
    const id = this.project.rootDoc_id
    return typeof id === "string" && id ? id : undefined
  }

  get rootDocPath() {
    const docs = this.tree
    return docs.find((entity) => entity.id === this.rootDocId)?.path || ""
  }

  get compiler() {
    return typeof this.project.compiler === "string" ? this.project.compiler : ""
  }

  get imageName() {
    return typeof this.project.imageName === "string" ? this.project.imageName : ""
  }

  get canEdit() {
    return PERMITTED_EDIT.has(this.permissionsLevel)
  }

  /** Runs one operation at a time: Overleaf's join/leave epoch is per client. */
  run(task) {
    const started = this.queue.then(task, task)
    this.queue = started.catch(() => undefined)
    return started
  }

  /** Opens a document for one operation, and always closes it again. */
  async withDocument(docId, operation) {
    const snapshot = await this.#joinDocument(docId)
    try {
      return await operation(snapshot)
    } finally {
      try {
        await this.#leaveDocument(docId)
      } catch {
        // A socket that died on the way out is not the operation's failure.
      }
    }
  }

  async #joinDocument(docId) {
    const reply = await this.peer.call("joinDoc", [docId, { encodeRanges: true, supportsHistoryOT: true }])
    const [error, lines, version, , , type = "sharejs-text-ot"] = Array.isArray(reply) ? reply : []
    if (error) throw new OverleafError("REMOTE_ERROR", `Overleaf 不让打开这个文档：${JSON.stringify(error)}`)
    if (!Number.isInteger(version)) throw new OverleafError("PROTOCOL_UNSUPPORTED", "joinDoc 没给出版本号。")
    if (type !== "sharejs-text-ot" && type !== "sharejs") {
      throw new OverleafError("PROTOCOL_UNSUPPORTED", `这个文档用的是 ${type} 协议，本插件只认 sharejs。`)
    }
    if (!Array.isArray(lines) || lines.some((line) => typeof line !== "string")) {
      throw new OverleafError("PROTOCOL_UNSUPPORTED", "joinDoc 的正文不是一组字符串。")
    }
    return { docId, version, protocol: "sharejs", content: normalizeLf(lines.map(decodeLegacyLine).join("\n")) }
  }

  async #leaveDocument(docId) {
    const reply = await this.peer.call("leaveDoc", [docId])
    const [error] = Array.isArray(reply) ? reply : []
    if (error) throw new OverleafError("REMOTE_ERROR", `leaveDoc 失败：${JSON.stringify(error)}`)
  }

  /**
   * Sends one OT update and waits for the server to confirm the version.
   *
   * The acknowledgement that comes back from `applyOtUpdate` only means the
   * update was received; the `otUpdateApplied` event with our exact version is
   * what says it landed. A failure after the send leaves the outcome unknown.
   */
  async applyUpdate(docId, update, { timeoutMs = 20_000 } = {}) {
    if (this.closed) throw retryable("REMOTE_ERROR", "socket 已经断了，什么都没发出去。")
    if (!this.canEdit) {
      throw new OverleafError("PERMISSION_DENIED", `这个账号在项目里是 ${this.permissionsLevel}，改不了文档。`)
    }
    let onApplied
    let onError
    const settled = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        reject(new OverleafError("TIMEOUT", "等 Overleaf 确认写入超时了。", { retryable: false }))
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        this.peer.off("otUpdateApplied", onApplied)
        this.peer.off("otUpdateError", onError)
      }
      onApplied = (message) => {
        // Overleaf echoes the version the update was applied to, not the one it produced.
        if (message && message.doc === docId && message.v === update.v) {
          cleanup()
          resolve(message)
        }
      }
      onError = (reason, message) => {
        if (message && message.doc_id !== undefined && message.doc_id !== docId) return
        cleanup()
        this.closed = true
        reject(
          new OverleafError("OUTCOME_UNKNOWN", `Overleaf 报了一个文档错误（${JSON.stringify(reason)}），写入结果未知，先读一次确认。`),
        )
      }
      this.peer.on("otUpdateApplied", onApplied)
      this.peer.on("otUpdateError", onError)
    })

    try {
      const reply = await this.peer.call("applyOtUpdate", [docId, update], timeoutMs)
      const [error] = Array.isArray(reply) ? reply : []
      if (error) throw new OverleafError("REMOTE_ERROR", `Overleaf 拒了这次写入：${JSON.stringify(error)}`)
      await settled
    } catch (error) {
      this.peer.off("otUpdateApplied", onApplied)
      this.peer.off("otUpdateError", onError)
      // Anything but "it never reached the server" means the document may have changed.
      if (error instanceof OverleafError && ["TIMEOUT", "OUTCOME_UNKNOWN"].includes(error.code)) throw error
      throw new OverleafError("OUTCOME_UNKNOWN", `写入发出去之后出了错（${error?.message || error}），先读一次确认。`)
    }
  }

  close() {
    this.closed = true
    try {
      this.peer.close()
    } catch {}
  }
}

/** A refused join names why, in the vocabulary the tools use. */
function rejectionError(payload) {
  const reason = String(payload?.code || payload?.reason || payload?.message || "")
  const details = { reason }
  if (/invalid_session|unauthor/i.test(reason)) {
    return new OverleafError("AUTH_EXPIRED", `Overleaf 拒绝了 socket 连接（${reason}）。`, { details })
  }
  if (/rate/i.test(reason)) return retryable("RATE_LIMITED", `Overleaf 限流了加入项目（${reason}）。`, details)
  if (/not_found/i.test(reason)) return new OverleafError("NOT_FOUND", "Overleaf 找不到这个项目。", { details })
  return retryable("REMOTE_ERROR", `Overleaf 拒绝了 socket 连接（${reason || "没给原因"}）。`, details)
}