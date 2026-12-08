import assert from "node:assert/strict"
import test from "node:test"

import { encodeEvent, parseHandshake, parsePacket } from "../lib/socketio.mjs"

test("an event is encoded the way Socket.IO 0.9 reads it", () => {
  assert.equal(encodeEvent("joinProject", [{ project_id: "abc" }]), '5:::{"name":"joinProject","args":[{"project_id":"abc"}]}')
  assert.equal(encodeEvent("joinDoc", ["d1", { encodeRanges: true }], 3), '5:3+::{"name":"joinDoc","args":["d1",{"encodeRanges":true}]}')
})

test("the packets Overleaf actually sends are understood", () => {
  assert.deepEqual(parsePacket("1::"), { type: "connect" })
  assert.deepEqual(parsePacket("2::"), { type: "heartbeat" })
  assert.deepEqual(parsePacket("0::"), { type: "disconnect" })
  assert.deepEqual(parsePacket('5:::{"name":"otUpdateApplied","args":[{"doc":"d1","v":7}]}'), {
    type: "event",
    name: "otUpdateApplied",
    args: [{ doc: "d1", v: 7 }],
  })
  assert.deepEqual(parsePacket('5:4+::{"name":"joinDoc","args":["d1"]}'), { type: "event", name: "joinDoc", args: ["d1"], ackId: 4 })
})

test("an acknowledgement carries the reply arguments", () => {
  // The ack id lives in the data field: `6:::<id>+<json>`.
  assert.deepEqual(parsePacket('6:::4+[null,["a","b"],7]'), { type: "ack", ackId: 4, args: [null, ["a", "b"], 7] })
  assert.deepEqual(parsePacket("6:::9+"), { type: "ack", ackId: 9, args: [] })
})

test("an error packet keeps its reason and reconnect advice", () => {
  assert.deepEqual(parsePacket("7:::1+0"), { type: "error", reason: "client not handshaken", advice: "reconnect" })
  assert.deepEqual(parsePacket("7:::2+1"), { type: "error", reason: "unauthorized", advice: undefined })
})

test("a packet this release does not know is refused, not guessed", () => {
  assert.throws(() => parsePacket("nonsense"), (error) => error.code === "PROTOCOL_UNSUPPORTED")
  assert.throws(() => parsePacket("9:::"), (error) => error.code === "PROTOCOL_UNSUPPORTED")
  assert.throws(() => parsePacket("5:::not json"), (error) => error.code === "PROTOCOL_UNSUPPORTED")
})

test("the legacy handshake is parsed into its parts", () => {
  assert.deepEqual(parseHandshake("AbC123:60:60:websocket,xhr-polling"), {
    sessionId: "AbC123",
    heartbeatSeconds: 60,
    connectionSeconds: 60,
    transports: ["websocket", "xhr-polling"],
  })
  assert.throws(() => parseHandshake("garbage"), (error) => error.code === "PROTOCOL_UNSUPPORTED")
})