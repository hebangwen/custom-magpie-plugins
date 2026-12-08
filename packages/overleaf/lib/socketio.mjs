// Socket.IO 0.9 over a raw WebSocket — the transport Overleaf's editor uses.
//
// Two pieces: the legacy handshake (`GET /socket.io/1/…`, whose response also
// sets the load-balancer cookie the WebSocket must reuse), and a peer that
// keeps heartbeats and correlates the acknowledgements of `call`.
import { OverleafError, authExpired, retryable } from "./errors.mjs"
import { openWebSocket } from "./ws.mjs"
import { USER_AGENT } from "./http.mjs"

// ---- packets ----------------------------------------------------------------

export function encodeEvent(name, args, ackId) {
  const id = ackId === undefined ? "" : `${ackId}+`
  return `5:${id}::${JSON.stringify({ name, args })}`
}

const ERROR_REASONS = ["transport not supported", "client not handshaken", "unauthorized"]

/** Parses one Socket.IO 0.9 packet; unknown shapes are refused, not guessed. */
export function parsePacket(value) {
  const text = typeof value === "string" ? value : value.toString("utf8")
  if (text === "0::") return { type: "disconnect" }
  if (text === "1::") return { type: "connect" }
  if (text === "2::") return { type: "heartbeat" }
  if (text === "8::") return { type: "noop" }
  const match = /^(\d):([^:]*):([^:]*):(.*)$/s.exec(text)
  if (!match) throw new OverleafError("PROTOCOL_UNSUPPORTED", "看不懂的 Socket.IO 包。")
  const [, type, rawId, , data] = match
  if (type === "3") return { type: "message", value: data }
  if (type === "5") {
    let event
    try {
      event = JSON.parse(data)
    } catch {
      throw new OverleafError("PROTOCOL_UNSUPPORTED", "Socket.IO 事件包不是 JSON。")
    }
    if (!event || typeof event.name !== "string" || !Array.isArray(event.args)) {
      throw new OverleafError("PROTOCOL_UNSUPPORTED", "Socket.IO 事件包缺 name/args。")
    }
    const ackId = rawId ? Number(rawId.replace(/\+$/, "")) : undefined
    return { type: "event", name: event.name, args: event.args, ...(ackId === undefined ? {} : { ackId }) }
  }
  if (type === "6") {
    const ack = /^(\d+)(?:\+(.*))?$/s.exec(data || "")
    if (!ack) throw new OverleafError("PROTOCOL_UNSUPPORTED", "Socket.IO ack 包格式不对。")
    let args = []
    if (ack[2]) {
      try {
        args = JSON.parse(ack[2])
      } catch {
        throw new OverleafError("PROTOCOL_UNSUPPORTED", "Socket.IO ack 负载不是 JSON。")
      }
      if (!Array.isArray(args)) throw new OverleafError("PROTOCOL_UNSUPPORTED", "Socket.IO ack 负载不是数组。")
    }
    return { type: "ack", ackId: Number(ack[1]), args }
  }
  if (type === "7") {
    const [rawReason = "", rawAdvice] = (data || "").split("+")
    const reason = /^\d+$/.test(rawReason) ? ERROR_REASONS[Number(rawReason)] : rawReason || "socket error"
    return { type: "error", reason, advice: rawAdvice === "0" ? "reconnect" : undefined }
  }
  throw new OverleafError("PROTOCOL_UNSUPPORTED", `不支持的 Socket.IO 包类型 ${type}。`)
}

export function parseHandshake(text) {
  const [sessionId, heartbeat, connection, transports] = String(text).trim().split(":")
  if (!sessionId || !transports) throw new OverleafError("PROTOCOL_UNSUPPORTED", "Socket.IO 握手响应格式不对。")
  return {
    sessionId,
    heartbeatSeconds: Number(heartbeat) || 60,
    connectionSeconds: Number(connection) || 60,
    transports: transports.split(","),
  }
}

// ---- the peer ---------------------------------------------------------------

class Peer {
  constructor(socket) {
    this.socket = socket
    this.pending = new Map()
    this.nextAck = 1
    this.closed = false
    this.listeners = new Map()

    socket.on("message", (data) => this.#onMessage(data))
    socket.on("error", (error) => this.#fail(error))
    socket.on("close", () => {
      this.closed = true
      this.#failAll(new OverleafError("OUTCOME_UNKNOWN", "Overleaf 的 socket 断开了。"))
      this.#emit("disconnect")
    })
  }

  on(name, handler) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set())
    this.listeners.get(name).add(handler)
    return this
  }

  off(name, handler) {
    this.listeners.get(name)?.delete(handler)
    return this
  }

  once(name, handler) {
    const wrapper = (...args) => {
      this.off(name, wrapper)
      handler(...args)
    }
    return this.on(name, wrapper)
  }

  #emit(name, ...args) {
    for (const handler of this.listeners.get(name) || []) {
      try {
        handler(...args)
      } catch {
        // A listener's own failure must not take the socket down.
      }
    }
  }

  sendEvent(name, args) {
    if (this.closed) throw new OverleafError("REMOTE_ERROR", "Overleaf 的 socket 没连上。", { retryable: true })
    this.socket.send(encodeEvent(name, args))
  }

  /** Sends an event with an acknowledgement id and resolves with the server's reply. */
  call(name, args, timeoutMs = 30_000) {
    if (this.closed) throw new OverleafError("REMOTE_ERROR", "Overleaf 的 socket 没连上。", { retryable: true })
    const ackId = this.nextAck++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(ackId)
        reject(new OverleafError("TIMEOUT", `等 Overleaf 回 ${name} 超时了。`, { retryable: false }))
      }, timeoutMs)
      this.pending.set(ackId, { resolve, reject, timer })
      this.socket.send(encodeEvent(name, args, ackId))
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.socket.close()
    } catch {}
  }

  #fail(error) {
    if (this.closed) return
    this.#failAll(error instanceof OverleafError ? error : retryable("REMOTE_ERROR", `socket 出错：${error?.message || error}`))
    this.#emit("error", error)
    this.close()
  }

  #failAll(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.pending.clear()
  }

  #onMessage(data) {
    let packet
    try {
      packet = parsePacket(data)
    } catch (error) {
      this.#fail(error)
      return
    }

    if (packet.type === "heartbeat") {
      try {
        this.socket.send("2::")
      } catch {}
      return
    }
    if (packet.type === "connect") {
      this.#emit("connect")
      return
    }
    if (packet.type === "disconnect") {
      this.close()
      return
    }
    if (packet.type === "ack") {
      const pending = this.pending.get(packet.ackId)
      if (pending) {
        clearTimeout(pending.timer)
        this.pending.delete(packet.ackId)
        pending.resolve(packet.args)
      }
      return
    }
    if (packet.type === "event") {
      this.#emit(packet.name, ...packet.args)
      return
    }
    if (packet.type === "error") {
      this.#fail(
        new OverleafError("REMOTE_ERROR", `Overleaf 的 socket 报了错：${packet.reason}`, {
          retryable: packet.advice === "reconnect",
        }),
      )
    }
  }
}

/**
 * Performs the Socket.IO 0.9 handshake and returns a live peer for a project.
 *
 * The handshake's `Set-Cookie` is what routes the following WebSocket to the
 * same real-time instance; dropping it gets a connection that opens and is
 * closed again with no answer, which is why the jar is read again after it.
 */
export async function openSocket({ http, projectId, timeoutMs = 20_000 } = {}) {
  const handshakeUrl = http.url(`/socket.io/1/?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`)
  const res = await http.request("GET", `/socket.io/1/?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`, {
    skipCsrf: true,
    allowRedirect: false,
    accept: "text/plain",
    timeoutMs,
  })
  const handshake = parseHandshake(res.text)
  if (!handshake.transports.includes("websocket")) {
    throw new OverleafError("PROTOCOL_UNSUPPORTED", "Overleaf 这次没有提供 websocket 传输。")
  }

  const cookie = http.jar.header(handshakeUrl)
  if (!cookie) throw authExpired("没有可用的会话 cookie")

  const wsUrl = http.baseUrl.replace(/^http/, "ws") + `/socket.io/1/websocket/${handshake.sessionId}`
  const socket = openWebSocket(wsUrl, {
    headers: {
      Cookie: cookie,
      Origin: http.baseUrl,
      "User-Agent": USER_AGENT,
    },
    timeoutMs,
  })

  const peer = new Peer(socket)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      peer.close()
      reject(new OverleafError("TIMEOUT", "等 Overleaf 的 socket 打开超时了。", { retryable: true }))
    }, timeoutMs)
    socket.once("open", () => {
      clearTimeout(timer)
      resolve()
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(new OverleafError("REMOTE_ERROR", `socket 升级失败：${error?.message || error}`, { retryable: true }))
    })
    socket.once("close", ({ code } = {}) => {
      clearTimeout(timer)
      reject(new OverleafError("REMOTE_ERROR", `socket 在打开之前就关了（${code ?? "?"}）。`, { retryable: true }))
    })
  })

  return { peer, handshake }
}