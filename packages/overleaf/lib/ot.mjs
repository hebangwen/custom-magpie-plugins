// Turning "this text became that text" into a ShareJS operation, and the
// revision token that makes a write safe.
//
// ShareJS applies components in order, each with a position in the text the
// previous ones left, so one replace is two components: delete, then insert at
// the same place.
import { createHash } from "node:crypto"
import { OverleafError } from "./errors.mjs"

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff

/**
 * A single replace of the span that actually changed.
 *
 * The common prefix and suffix are found by code unit but never split a
 * surrogate pair, so a change next to an emoji keeps the emoji intact.
 */
export function buildOperation(before, after) {
  const a = String(before)
  const b = String(after)
  if (a === b) return []

  let start = 0
  const limit = Math.min(a.length, b.length)
  while (start < limit && a[start] === b[start]) start += 1
  if (start > 0 && isHighSurrogate(a.charCodeAt(start - 1))) start -= 1

  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }
  if (endA < a.length && isHighSurrogate(a.charCodeAt(endA))) endA += 1
  if (endB < b.length && isHighSurrogate(b.charCodeAt(endB))) endB += 1

  const removed = a.slice(start, endA)
  const inserted = b.slice(start, endB)

  // Overleaf's editor refuses an insertion that sends again a character outside
  // the BMP the document already holds. Splitting the change around such a
  // character is what keeps both sides the same text; when the change would need
  // that character moved, the honest answer is to say so rather than corrupt it.
  if (containsOutsideBmp(inserted) && containsOutsideBmp(a)) {
    const shared = [...inserted].filter((char) => char.codePointAt(0) > 0xffff && a.includes(char))
    if (shared.length > 0) {
      throw new OverleafError(
        "UPDATE_TOO_LARGE",
        `这次改动要重写文档里已有的表情/非常用字符（${shared.join(" ")}），Overleaf 的编辑器会拒绝。` +
          "把改动拆小，避开那个字符再试。",
      )
    }
  }

  const operation = []
  if (removed) operation.push({ p: start, d: removed })
  if (inserted) operation.push({ p: start, i: inserted })
  return operation
}

function containsOutsideBmp(text) {
  for (const char of text) if (char.codePointAt(0) > 0xffff) return true
  return false
}

/** Applies a ShareJS operation locally; used to check a plan before sending it. */
export function applyOperation(text, operation) {
  let out = String(text)
  for (const component of operation) {
    if (typeof component.p !== "number") throw new Error("component without position")
    const at = component.p
    if (typeof component.d === "string" && component.d) {
      if (out.slice(at, at + component.d.length) !== component.d) {
        throw new Error(`delete at ${at} does not match the document`)
      }
      out = out.slice(0, at) + out.slice(at + component.d.length)
    }
    if (typeof component.i === "string" && component.i) {
      out = out.slice(0, at) + component.i + out.slice(at)
    }
  }
  return out
}

/** Applies `edits` ({oldText, newText}) to a document, each on exactly one match. */
export function applyEdits(text, edits) {
  let out = String(text)
  for (const [index, edit] of edits.entries()) {
    const oldText = String(edit?.oldText ?? "")
    const newText = String(edit?.newText ?? "")
    if (!oldText) {
      throw new OverleafError("INVALID_ARGUMENT", `第 ${index + 1} 处替换的 oldText 是空的。`)
    }
    const first = out.indexOf(oldText)
    if (first < 0) {
      throw new OverleafError("INVALID_ARGUMENT", `第 ${index + 1} 处替换找不到要改的文字：${oldText.slice(0, 60)}`)
    }
    if (out.indexOf(oldText, first + 1) >= 0) {
      throw new OverleafError(
        "INVALID_ARGUMENT",
        `第 ${index + 1} 处替换的文字在文中出现了不止一次，改成更长的片段：${oldText.slice(0, 60)}`,
      )
    }
    out = out.slice(0, first) + newText + out.slice(first + oldText.length)
  }
  return out
}

export const hashOf = (content) => createHash("sha256").update(String(content), "utf8").digest("hex")

const encodeBase64Url = (text) => Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

const decodeBase64Url = (text) => Buffer.from(String(text).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")

/**
 * The token a read hands back and a write checks.
 *
 * It carries enough to answer "is this the document I read?" without asking
 * the server: the version and a hash of the text. Nothing secret is in it, and
 * it is not a credential — the session cookie is.
 */
export function buildRevision({ projectId, docId, version, content, trackChangesActive }) {
  const payload = {
    format: 1,
    projectId,
    docId,
    protocol: "sharejs",
    otVersion: version,
    sha256: hashOf(content),
    ...(trackChangesActive ? { trackChangesActive: true } : {}),
  }
  return encodeBase64Url(JSON.stringify(payload))
}

export function parseRevision(token) {
  try {
    const payload = JSON.parse(decodeBase64Url(token))
    if (!payload || payload.format !== 1 || !payload.docId || !Number.isInteger(payload.otVersion) || !payload.sha256) {
      throw new Error("missing fields")
    }
    return payload
  } catch {
    throw new OverleafError("INVALID_ARGUMENT", "revision 不是本插件给的（格式不对）。重新 overleaf_read 一次再来写。")
  }
}

/** Throws unless `revision` still describes `snapshot`. */
export function assertRevisionCurrent(revision, snapshot, projectId) {
  if (revision.docId !== snapshot.docId) {
    throw new OverleafError("INVALID_ARGUMENT", "这个 revision 是另一份文档的。重新读一次。")
  }
  if (revision.projectId !== projectId) {
    throw new OverleafError("INVALID_ARGUMENT", "这个 revision 是另一个项目的。重新读一次。")
  }
  if (revision.otVersion !== snapshot.version || revision.sha256 !== hashOf(snapshot.content)) {
    throw new OverleafError(
      "REVISION_CONFLICT",
      "文档在你读完以后被改过了（可能你同时在网页端编辑）。重新读一次拿新的 revision 再写。",
    )
  }
}