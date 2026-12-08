import assert from "node:assert/strict"
import test from "node:test"

import {
  applyEdits,
  applyOperation,
  assertRevisionCurrent,
  buildOperation,
  buildRevision,
  hashOf,
  parseRevision,
} from "../lib/ot.mjs"

const roundTrip = (before, after) => {
  const operation = buildOperation(before, after)
  assert.equal(applyOperation(before, operation), after, `op for ${JSON.stringify(before)} → ${JSON.stringify(after)} does not reproduce it`)
  return operation
}

test("a change becomes a delete and an insert at the same place", () => {
  const before = "吞吐 22.8 → 38.0 tok/s"
  const operation = roundTrip(before, "吞吐 22.8 → 41.5 tok/s")
  assert.equal(operation.length, 2, "one delete and one insert, not a rewrite")
  assert.equal(operation[0].p, before.indexOf("38.0"))
  assert.equal(operation[0].d, "38.0")
  assert.equal(operation[1].p, operation[0].p)
  assert.equal(operation[1].i, "41.5")
})

test("the untouched prefix and suffix are never sent again", () => {
  const before = "a".repeat(5000) + "OLD" + "b".repeat(5000)
  const after = "a".repeat(5000) + "NEW" + "b".repeat(5000)
  const operation = roundTrip(before, after)
  assert.equal(operation.length, 2)
  assert.equal(operation[0].d, "OLD")
  assert.equal(operation[0].i, undefined)
})

test("an insertion is one component, a deletion is one component", () => {
  assert.deepEqual(buildOperation("ab", "axb"), [{ p: 1, i: "x" }])
  assert.deepEqual(buildOperation("axb", "ab"), [{ p: 1, d: "x" }])
  assert.deepEqual(buildOperation("same", "same"), [])
})

test("a change next to an emoji never splits its surrogate pair", () => {
  const before = "前😀文"
  const after = "前😀新文"
  const operation = roundTrip(before, after)
  const at = operation[0].p
  assert.ok(!(before.charCodeAt(at) >= 0xdc00 && before.charCodeAt(at) <= 0xdfff), "the split point is not inside a surrogate pair")
})

test("re-inserting an emoji the document already holds is refused, not guessed", () => {
  // Moving an emoji means the operation would have to send it again, which
  // Overleaf's editor rejects; the plugin says so instead of corrupting the file.
  assert.throws(
    () => buildOperation("开头😀结尾这里", "开头结尾这里😀"),
    (error) => error.code === "UPDATE_TOO_LARGE" && /表情/.test(error.message),
  )
})

test("edits replace each oldText exactly once", () => {
  assert.equal(applyEdits("a b a", [{ oldText: "b", newText: "B" }]), "a B a")
  assert.throws(
    () => applyEdits("a b a", [{ oldText: "a", newText: "x" }]),
    (error) => error.code === "INVALID_ARGUMENT" && /不止一次/.test(error.message),
  )
  assert.throws(
    () => applyEdits("abc", [{ oldText: "zz", newText: "x" }]),
    (error) => error.code === "INVALID_ARGUMENT" && /找不到/.test(error.message),
  )
  assert.throws(
    () => applyEdits("abc", [{ oldText: "", newText: "x" }]),
    (error) => error.code === "INVALID_ARGUMENT" && /空的/.test(error.message),
  )
  assert.equal(applyEdits("abc", [{ oldText: "b", newText: "" }]), "ac", "an empty replacement deletes")
})

test("a revision round-trips and pins the text it was read from", () => {
  const content = "\\documentclass{resume}\n"
  const revision = buildRevision({ projectId: "p1", docId: "d1", version: 7, content })
  const parsed = parseRevision(revision)
  assert.equal(parsed.projectId, "p1")
  assert.equal(parsed.docId, "d1")
  assert.equal(parsed.otVersion, 7)
  assert.equal(parsed.sha256, hashOf(content))

  assert.doesNotThrow(() => assertRevisionCurrent(parsed, { docId: "d1", version: 7, content }, "p1"))
})

test("a revision from before someone else's edit is refused", () => {
  const revision = parseRevision(buildRevision({ projectId: "p1", docId: "d1", version: 7, content: "old" }))

  assert.throws(
    () => assertRevisionCurrent(revision, { docId: "d1", version: 8, content: "old" }, "p1"),
    (error) => error.code === "REVISION_CONFLICT" && /被改过/.test(error.message),
  )
  assert.throws(
    () => assertRevisionCurrent(revision, { docId: "d1", version: 7, content: "changed" }, "p1"),
    (error) => error.code === "REVISION_CONFLICT",
    "the same version with different text is still a conflict",
  )
  assert.throws(
    () => assertRevisionCurrent(revision, { docId: "other", version: 7, content: "old" }, "p1"),
    (error) => error.code === "INVALID_ARGUMENT",
  )
  assert.throws(
    () => assertRevisionCurrent(revision, { docId: "d1", version: 7, content: "old" }, "p2"),
    (error) => error.code === "INVALID_ARGUMENT",
  )
})

test("a revision this plugin did not mint is refused with what to do", () => {
  assert.throws(
    () => parseRevision("not-a-revision"),
    (error) => error.code === "INVALID_ARGUMENT" && /重新 overleaf_read/.test(error.message),
  )
})