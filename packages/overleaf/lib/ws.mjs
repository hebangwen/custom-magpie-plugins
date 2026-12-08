// A WebSocket client, because Node's built-in one cannot send request headers
// and Overleaf authenticates the real-time connection with a Cookie header.
//
// Only what Socket.IO 0.9 needs: text frames, fragmentation, ping/pong, close.
// RFC 6455 client side — every frame we send is masked, as the spec requires.
import { connect as netConnect } from "node:net"
import { connect as tlsConnect } from "node:tls"
import { createHash, randomBytes } from "node:crypto"
import { EventEmitter } from "node:events"

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa }

/**
 * Opens a WebSocket and resolves once the server accepted the upgrade.
 * The returned emitter sends `open`, `message` (Buffer), `close` ({code,reason})
 * and `error`.
 */
export function openWebSocket(url, { headers = {}, timeoutMs = 15_000 } = {}) {
  const target = new URL(url)
  const secure = target.protocol === "wss:"
  const host = target.hostname
  const port = Number(target.port || (secure ? 443 : 80))
  const path = `${target.pathname}${target.search}`

  const key = randomBytes(16).toString("base64")
  const emitter = new EventEmitter()
  emitter.readyState = 0 // 0 connecting, 1 open, 2 closing, 3 closed

  const socket = secure ? tlsConnect({ host, port, servername: host }) : netConnect({ host, port })
  socket.setNoDelay(true)

  let incoming = Buffer.alloc(0)
  let upgraded = false
  let fragments = []
  let closed = false
  let timer

  const shutdown = (code, reason) => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    emitter.readyState = 3
    try {
      socket.destroy()
    } catch {}
    emitter.emit("close", { code, reason })
  }

  const fail = (error) => {
    if (closed) return
    emitter.emit("error", error)
    shutdown(1006, error?.message || "socket error")
  }

  const sendFrame = (opcode, payload) => {
    if (emitter.readyState !== 1) return false
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8")
    const mask = randomBytes(4)
    let header
    if (body.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | body.length])
    } else if (body.length < 65536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 126
      header.writeUInt16BE(body.length, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 127
      header.writeBigUInt64BE(BigInt(body.length), 2)
    }
    const masked = Buffer.from(body)
    for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4]
    try {
      socket.write(Buffer.concat([header, mask, masked]))
      return true
    } catch (error) {
      fail(error)
      return false
    }
  }

  timer = setTimeout(() => fail(new Error("websocket handshake timed out")), timeoutMs)

  socket.once(secure ? "secureConnect" : "connect", () => {
    const request = [
      `GET ${path} HTTP/1.1`,
      `Host: ${target.host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      "",
      "",
    ].join("\r\n")
    socket.write(request)
  })

  socket.on("data", (chunk) => {
    incoming = Buffer.concat([incoming, chunk])

    if (!upgraded) {
      const end = incoming.indexOf("\r\n\r\n")
      if (end < 0) return
      const head = incoming.subarray(0, end).toString("latin1")
      incoming = incoming.subarray(end + 4)
      const statusLine = head.split("\r\n")[0] || ""
      if (!/^HTTP\/1\.1 101/.test(statusLine)) {
        fail(new Error(`websocket upgrade refused: ${statusLine}`))
        return
      }
      const accept = /^sec-websocket-accept:\s*(\S+)/im.exec(head)?.[1]
      const expected = createHash("sha1").update(key + GUID).digest("base64")
      if (accept && accept !== expected) {
        fail(new Error("websocket accepted a bad Sec-WebSocket-Accept"))
        return
      }
      upgraded = true
      clearTimeout(timer)
      emitter.readyState = 1
      emitter.emit("open")
    }

    for (;;) {
      if (incoming.length < 2) return
      const first = incoming[0]
      const second = incoming[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (incoming.length < 4) return
        length = incoming.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (incoming.length < 10) return
        length = Number(incoming.readBigUInt64BE(2))
        offset = 10
      }
      const maskLength = masked ? 4 : 0
      if (incoming.length < offset + maskLength + length) return

      let payload = incoming.subarray(offset + maskLength, offset + maskLength + length)
      if (masked) {
        const mask = incoming.subarray(offset, offset + 4)
        const unmasked = Buffer.from(payload)
        for (let i = 0; i < unmasked.length; i += 1) unmasked[i] ^= mask[i % 4]
        payload = unmasked
      }
      incoming = incoming.subarray(offset + maskLength + length)

      if (opcode === OPCODE.ping) {
        sendFrame(OPCODE.pong, payload)
        continue
      }
      if (opcode === OPCODE.pong) continue
      if (opcode === OPCODE.close) {
        // Echo the close frame, then report the code the server chose.
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        sendFrame(OPCODE.close, payload.subarray(0, 2))
        shutdown(code, payload.subarray(2).toString("utf8"))
        return
      }
      if (opcode === OPCODE.continuation) {
        fragments.push(payload)
        if (!fin) continue
        const whole = Buffer.concat(fragments)
        fragments = []
        emitter.emit("message", whole)
        continue
      }
      if (opcode === OPCODE.text || opcode === OPCODE.binary) {
        if (!fin) {
          fragments = [payload]
          continue
        }
        emitter.emit("message", payload)
      }
    }
  })

  socket.on("error", (error) => fail(error))
  socket.on("close", () => shutdown(1006, "connection closed"))

  Object.assign(emitter, {
    send(text) {
      return sendFrame(OPCODE.text, text)
    },
    close() {
      if (closed) return
      emitter.readyState = 2
      sendFrame(OPCODE.close, Buffer.from([0x03, 0xe8]))
      shutdown(1000, "client closed")
    },
  })

  return emitter
}