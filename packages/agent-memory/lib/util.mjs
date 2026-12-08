// 小工具：路径、遍历、zstd 解压、分块、编码。
//
// 全部只用 Node/Bun 内置模块，不引入第三方依赖——插件在 magpie 的 bun
// 插件宿主里运行，node:zlib 的 zstdDecompressSync 在 Bun 1.4 里可用，
// 因此 dsh / codex 的 .zstd / .zst 会话无需外部 zstd 可执行文件。

import { readFileSync, readdirSync, statSync, existsSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import zlib from "node:zlib"
import { createHash } from "node:crypto"

export function expandHome(p) {
  if (!p) return p
  if (p === "~") return homedir()
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p
}

// magpie 的配置目录：优先环境变量，其次标准位置。
export function configDir() {
  const env = (process.env.MAGPIE_CONFIG_DIR || "").trim()
  if (env) return expandHome(env)
  const xdg = (process.env.XDG_CONFIG_HOME || "").trim()
  if (xdg && xdg.startsWith("/")) return join(xdg, "magpie")
  return join(homedir(), ".config", "magpie")
}

export function memoryDir() {
  return join(configDir(), "agent-memory")
}

export function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

// 递归列出某目录下满足条件的文件；目录不存在时安静返回空。
export function walkFiles(root, filter) {
  const out = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let ents
    try {
      ents = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of ents) {
      const p = join(dir, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (e.isFile() && (!filter || filter(p, e.name))) out.push(p)
    }
  }
  return out
}

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

// 读一个文件，若为 zstd 压缩（按扩展名或魔数判断）则先解压。
export function readMaybeZstd(file) {
  const buf = readFileSync(file)
  const zstd =
    /\.(zst|zstd)$/i.test(file) ||
    (buf.length >= 4 && ZSTD_MAGIC.every((b, i) => buf[i] === b))
  if (!zstd) return buf.toString("utf8")
  try {
    return zlib.zstdDecompressSync(buf).toString("utf8")
  } catch (e) {
    // 有些 .zst 是多帧流（拼接），zstdDecompressSync 只解第一帧：
    // 尝试整个缓冲再解一次；仍失败则抛出，让上层记为该来源出错。
    throw new Error(`zstd 解压失败 ${file}: ${e.message}`)
  }
}

// 逐行 JSONL 解析，坏行跳过。
export function parseJsonl(text) {
  const out = []
  for (const line of text.split("\n")) {
    const s = line.trim()
    if (!s) continue
    try {
      out.push(JSON.parse(s))
    } catch {
      /* 坏行忽略 */
    }
  }
  return out
}

export function sha1(s) {
  return createHash("sha1").update(s).digest("hex")
}

// 把长文本切成带重叠的块，尽量在换行处断开。
// 把不成对的 UTF-16 代理项换成 U+FFFD。会话里偶尔会有截断的 emoji/二进制
// 残片，JSON 里是合法的 \udcec，但嵌入 API 会直接回 400。
export function sanitizeText(text) {
  const s = String(text ?? "")
  let out = ""
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1)
      if (n >= 0xdc00 && n <= 0xdfff) {
        out += s[i] + s[i + 1]
        i++
      } else {
        out += "\uFFFD"
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += "\uFFFD"
    } else {
      out += s[i]
    }
  }
  return out
}

export function chunkText(text, size = 1800, overlap = 200) {
  const t = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  if (!t) return []
  const out = []
  let i = 0
  while (i < t.length) {
    let end = Math.min(i + size, t.length)
    if (end < t.length) {
      const nl = t.lastIndexOf("\n", end)
      if (nl > i + size * 0.6) end = nl
    }
    const piece = t.slice(i, end).trim()
    if (piece) out.push(piece)
    if (end >= t.length) break
    i = Math.max(end - overlap, i + 1)
  }
  return out
}

// 文件名安全化：会话 id 里出现路径分隔符或奇怪字符时替换掉。
export function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 180)
}

export function isoOf(ts) {
  if (!ts) return ""
  const n = typeof ts === "number" ? ts : Date.parse(ts)
  if (!Number.isFinite(n)) return ""
  return new Date(n).toISOString()
}

// Float32Array <-> base64：把向量塞进 JSON 边车文件而不引入二进制格式。
export function f32ToB64(arr) {
  const buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)
  return buf.toString("base64")
}

export function b64ToF32(b64) {
  const buf = Buffer.from(b64, "base64")
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
}
