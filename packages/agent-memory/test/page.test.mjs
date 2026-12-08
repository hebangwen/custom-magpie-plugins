// 设置页的静态检查：页面只能加载自己文件夹里的文件（沙箱里没有网络，也
// 没有 module 的 CORS），所以它另存了一份参数表和两份文案；这里守住这些
// 容易各改各的地方。页面逻辑本身在浏览器里跑，不在单测里模拟 DOM。
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { DEFAULTS, AGENTS, sanitize } from "../lib/config.mjs"
import "../page/schema.js"
import "../page/i18n.js"

const pageDir = new URL("../page/", import.meta.url)
const readPage = (name) => readFileSync(new URL(name, pageDir), "utf8")

const schema = globalThis.MemoryPageSchema
const dict = globalThis.MemoryPageI18n
const fields = schema.GROUPS.flatMap((group) => group.fields)

test("页面的默认值和来源表跟 lib/config.mjs 一致", () => {
  assert.deepEqual(schema.DEFAULTS, DEFAULTS)
  assert.deepEqual(schema.AGENTS.map((a) => a.id), AGENTS)
  for (const a of schema.AGENTS) {
    assert.match(a.path, /^(~\/|\/)/, `${a.id} 的会话路径要写成可读的绝对形式`)
  }
})

test("页面的允许区间就是 sanitize 的夹取边界", () => {
  for (const [key, [lo, hi]] of Object.entries(schema.LIMITS)) {
    assert.equal(sanitize({ [key]: lo - 1 })[key], lo, `${key} 的下限`)
    assert.equal(sanitize({ [key]: hi + 1 })[key], hi, `${key} 的上限`)
  }
  assert.deepEqual(sanitize(DEFAULTS), DEFAULTS)
})

test("每个默认值都有字段，每个字段都有两种语言的标签和提示", () => {
  const keys = new Set(fields.map((f) => f.key))
  for (const key of Object.keys(DEFAULTS)) {
    if (key === "sources") continue
    assert.ok(keys.has(key), `默认值 ${key} 在页面上没有对应字段`)
  }
  for (const f of fields) {
    for (const key of [f.label, f.hint, f.unit].filter(Boolean)) {
      assert.ok(dict.zh[key], `缺中文文案 ${key}`)
      assert.ok(dict.en[key], `缺英文文案 ${key}`)
    }
  }
})

test("中英文案键一致，页面引用的键都在", () => {
  assert.deepEqual(Object.keys(dict.zh).sort(), Object.keys(dict.en).sort())

  const used = new Set()
  for (const text of [readPage("app.js"), readPage("index.html")]) {
    for (const m of text.matchAll(/["']((?:page|sources|recall|chunk|embed|field|unit|live|foot)\.[\w.]+)["']/g)) {
      used.add(m[1])
    }
  }
  for (const f of fields) for (const key of [f.label, f.hint, f.unit]) if (key) used.add(key)

  assert.ok(used.size > 20, "文案键抽取没抓到东西，检查一下正则")
  for (const key of used) {
    assert.ok(dict.zh[key], `页面用了 ${key}，中文文案里没有`)
    assert.ok(dict.en[key], `页面用了 ${key}，英文文案里没有`)
  }
})

test("页面只加载自己文件夹里的文件，不用 module，不连网", () => {
  const html = readPage("index.html")
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/)
  for (const name of ["style.css", "schema.js", "i18n.js", "app.js"]) {
    assert.ok(html.includes(name), `index.html 没有加载 ${name}`)
  }
  // 沙箱页面的 origin 是不透明的，跨源取 module 会被 CSP 拦下
  assert.ok(!/type=["']module["']/.test(html), "页面不能用 ES module")
  assert.ok(!/https?:\/\//.test(html), "页面不能引用网络资源")
  for (const group of schema.GROUPS) {
    assert.ok(html.includes(`id="${group.id}-fields"`), `缺分组容器 ${group.id}-fields`)
  }
  for (const id of ["sources", "src-count", "src-toggle", "live-recall", "live-chunk", "chunk-err", "status", "save", "reset", "index", "store", "store-model", "store-scale", "switch", "switch-head", "switch-bar", "switch-fill", "switch-text", "switch-note", "rebuild", "rebuild-note", "last-build"]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺 #${id}`)
  }
})

test("静态兜底文案跟中文文案一致，JS 起来之前看到的就是它", () => {
  const html = readPage("index.html")
  const seen = new Set()
  for (const m of html.matchAll(/<([a-z]+)[^>]*data-i18n="([\w.]+)"[^>]*>([^<]*)</gi)) {
    const [, , key, text] = m
    const expected = dict.zh[key].replace(/\{n\}/g, String(schema.AGENTS.length))
    assert.equal(text.trim(), expected, `${key} 的兜底文案和中文文案不一致`)
    seen.add(key)
  }
  assert.ok(seen.size > 10, "没读到静态文案，检查一下正则")
})

test("页面不写死用户主目录", () => {
  for (const name of ["index.html", "style.css", "app.js", "schema.js", "i18n.js"]) {
    assert.ok(!/\/Users\/|[A-Za-z]:\\\\Users/.test(readPage(name)), `${name} 里不该出现本机绝对路径`)
  }
})
