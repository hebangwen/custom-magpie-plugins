import assert from "node:assert/strict"
import test from "node:test"

import { errorLines, parseLatexLog } from "../lib/logparse.mjs"

// A log the way TeX writes it under -file-line-error: located errors first,
// then a classic `! ` error, a wrapped warning, and the output line.
const log = [
  "This is XeTeX, Version 3.141592653",
  "(./main.tex",
  "./main.tex:20: Undefined control sequence.",
  "l.20 \\foo",
  "          ",
  "! Missing $ inserted.",
  "<inserted text>",
  "                $",
  "l.33 x^2",
  "",
  "Package hyperref Warning: Token not allowed in a PDF string (Unicode):",
  "(hyperref)                removing `math shift' on input line 41.",
  "",
  "LaTeX Warning: Reference `fig:one' on page 1 undefined on input line 55.",
  "",
  "Output written on output.pdf (2 pages, 34567 bytes).",
  "Transcript written on output.log.",
].join("\n")

test("both error shapes are located and counted", () => {
  const summary = parseLatexLog(log)
  assert.equal(summary.errorCount, 2)
  assert.deepEqual(
    summary.errors.map((error) => `${error.file ?? "?"}:${error.line ?? "?"}`),
    ["main.tex:20", "?:33"],
  )
  assert.match(summary.errors[0].message, /Undefined control sequence/)
  assert.equal(summary.errors[0].file, "main.tex", "the ./ prefix is stripped")
})

test("the source excerpt after l.<n> is never part of a message", () => {
  const summary = parseLatexLog(log)
  assert.ok(summary.errors.every((error) => !/x\^2|\\foo/u.test(error.message)))
})

test("warnings include their continuation line and the input line", () => {
  const summary = parseLatexLog(log)
  assert.equal(summary.warningCount, 2)
  const hyperref = summary.warnings.find((warning) => /hyperref/.test(warning.message))
  assert.match(hyperref.message, /Token not allowed in a PDF string/u)
  assert.match(hyperref.message, /removing/u, "the wrapped continuation is joined back on")
  assert.equal(hyperref.line, 41)
  assert.deepEqual(summary.undefinedReferences, ["fig:one"])
})

test("page count and PDF size come from the last line of a successful build", () => {
  const summary = parseLatexLog(log)
  assert.equal(summary.pageCount, 2)
  assert.equal(summary.pdfSizeBytes, 34567)
})

test("a build that produced nothing says zero pages", () => {
  assert.equal(parseLatexLog("No pages of output.").pageCount, 0)
})

test("a clean log is clean", () => {
  const summary = parseLatexLog("Output written on output.pdf (1 page, 31708 bytes).")
  assert.equal(summary.errorCount, 0)
  assert.equal(summary.warningCount, 0)
  assert.equal(summary.pageCount, 1)
  assert.equal(summary.pdfSizeBytes, 31708)
})

test("the error-line picker finds located and ! errors, nothing else", () => {
  const lines = errorLines(log)
  assert.equal(lines.length, 2)
  assert.match(lines[0], /^\.\/main\.tex:20: Undefined control sequence\.$/)
  assert.match(lines[1], /^! Missing \$ inserted\.$/)
})