// A reader for the LaTeX log a build leaves behind. It reports where a build
// went wrong, never what the document says: a message is the error or warning
// line alone, and the source excerpt TeX prints after `l.<n>` is not included.
//
// The regexes follow the log formats themselves (`-file-line-error` output,
// TeX's 79-column wrapping, `Output written on … (N pages, M bytes)`).

const MAX_MESSAGE_LENGTH = 240
const MAX_ENTRIES = 20
const TEX_LINE_WIDTH = 79

const FILE_LINE_ERROR = /^((?:\.{1,2}\/|\/)?[^\s:][^:]*\.[A-Za-z0-9]{1,10}):(\d+): (.*)$/u
const SOURCE_LINE = /^l\.(\d+)(?: |$)/u
const WARNING = /^(LaTeX|LaTeX Font|pdfTeX|Package (\S+)|Class (\S+)) Warning: (.*)$/u
const INPUT_LINE = /on input line (\d+)/u
const UNDEFINED = /\b(Reference|Citation) [`'‘"]([^'’"]+)['’"] on page \S+ undefined/u
const MISSING_FILE = /(?:File|I can't find file) [`'‘"]([^'’"]+)['’"](?: not found)?/u
const OUTPUT_WRITTEN = /^Output written on .*\((\d+) pages?, (\d+) bytes\)\.?$/u

const clip = (text) => {
  const message = text.trim().replace(/^l\.\d+ /u, "")
  return message.length <= MAX_MESSAGE_LENGTH ? message : message.slice(0, MAX_MESSAGE_LENGTH)
}

const projectPath = (path) => path.replace(/^(?:\/compile\/|\.\/)+/u, "")

/** Joins lines TeX broke at its print width back into the message they belong to. */
function unwrap(text) {
  const raw = text.split(/\r?\n/u)
  const lines = []
  for (let index = 0; index < raw.length; index += 1) {
    const at = index + 1
    let line = raw[index] ?? ""
    while (line.length > 0 && line.length % TEX_LINE_WIDTH === 0 && index + 1 < raw.length) {
      index += 1
      line += raw[index] ?? ""
    }
    lines.push({ text: line, at })
  }
  return lines
}

function add(list, value) {
  if (list.length < MAX_ENTRIES && value && !list.includes(value)) list.push(value)
}

const entry = (message, file, line) => ({
  ...(file === undefined ? {} : { file: projectPath(file) }),
  ...(line === undefined ? {} : { line }),
  message: clip(message),
})

/** The 1-based line of the `l.<n>` marker that follows an error. */
function sourceLine(lines, from) {
  for (let index = from; index < Math.min(lines.length, from + 12); index += 1) {
    const text = lines[index].text
    const match = SOURCE_LINE.exec(text)
    if (match !== null) return Number(match[1])
    if (text.startsWith("! ") || FILE_LINE_ERROR.test(text)) return undefined
  }
  return undefined
}

export function emptySummary() {
  return {
    errorCount: 0,
    warningCount: 0,
    errors: [],
    warnings: [],
    undefinedReferences: [],
    undefinedCitations: [],
    missingFiles: [],
  }
}

/** Reads an `output.log`, in either the classic `! ` or the -file-line-error form. */
export function parseLatexLog(text) {
  const lines = unwrap(String(text || ""))
  const summary = emptySummary()

  const error = (item) => {
    summary.errorCount += 1
    if (summary.errors.length < MAX_ENTRIES) summary.errors.push(item)
    noteMissing(summary, item.message)
  }
  const warning = (item) => {
    summary.warningCount += 1
    if (summary.warnings.length < MAX_ENTRIES) summary.warnings.push(item)
    const undefinedName = UNDEFINED.exec(item.message)
    if (undefinedName) add(undefinedName[1] === "Reference" ? summary.undefinedReferences : summary.undefinedCitations, undefinedName[2])
    noteMissing(summary, item.message)
  }
  const noteMissing = (target, message) => {
    const missing = MISSING_FILE.exec(message)
    if (missing && /not found|can't find/u.test(message)) add(target.missingFiles, projectPath(missing[1]))
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].text

    const located = FILE_LINE_ERROR.exec(line)
    if (located !== null) {
      error(entry(located[3], located[1], Number(located[2])))
      continue
    }
    if (line.startsWith("! ")) {
      error(entry(line.slice(2), undefined, sourceLine(lines, index + 1)))
      continue
    }
    const warningMatch = WARNING.exec(line)
    if (warningMatch !== null) {
      const continuation = warningMatch[2] ?? warningMatch[3] ?? (warningMatch[1] === "LaTeX Font" ? "Font" : undefined)
      let message = warningMatch[4]
      while (continuation !== undefined && lines[index + 1]?.text.startsWith(`(${continuation})`) === true) {
        index += 1
        message += ` ${lines[index].text.slice(continuation.length + 2).trim()}`
      }
      const at = INPUT_LINE.exec(message)
      const prefix = warningMatch[1] === "LaTeX" ? "" : `${warningMatch[1]} Warning: `
      warning(entry(`${prefix}${message}`, undefined, at === null ? undefined : Number(at[1])))
      continue
    }
    const written = OUTPUT_WRITTEN.exec(line)
    if (written !== null) {
      summary.pageCount = Number(written[1])
      summary.pdfSizeBytes = Number(written[2])
      continue
    }
    if (line.startsWith("No pages of output.")) summary.pageCount = 0
  }
  return summary
}

const ERROR_LINE = /^(?:! |.{0,400}:\d+: )/u

/** The lines of a log that look like the start of an error, for tools that ask for them. */
export function errorLines(text, { tail = 200 } = {}) {
  const lines = String(text || "").split(/\r?\n/u)
  const out = []
  for (const line of lines) {
    if (ERROR_LINE.test(line)) out.push(line.trim().slice(0, 400))
  }
  return out.slice(-tail)
}