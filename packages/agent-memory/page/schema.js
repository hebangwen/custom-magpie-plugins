// 设置页自己的参数表：来源、默认值、允许区间，以及每一组字段。
//
// 为什么单独一份、而不是从 lib/config.mjs 引：magpie 把插件页面关在一个
// 不透明 origin 的沙箱里，CSP 的 script-src 只认本页目录，ES module 的
// 跨源取文件会被拦下，所以页面只能加载自己文件夹里的 classic script。
// 这里与 lib/config.mjs 的 DEFAULTS/AGENTS 保持一致，test/page.test.mjs
// 在两边之间做断言，避免各改各的。
;(function (root) {
  // 各 agent 的会话落在哪里：页面上写出来，用户才知道「我的会话为什么没进来」。
  const AGENTS = [
    { id: "dsh", name: "dsh", path: "~/.dsh/sessions" },
    { id: "codex", name: "codex", path: "~/.codex/sessions" },
    { id: "claude", name: "claude code", path: "~/.claude/projects" },
    { id: "opencode", name: "opencode", path: "~/.local/share/opencode" },
    { id: "openclaw", name: "openclaw", path: "~/.openclaw/agents" },
    { id: "zcode", name: "zcode", path: "~/.zcode/cli/db" },
    { id: "qoder", name: "qoder", path: "~/Library/Application Support/com.qoder.app.stable" },
    { id: "workbuddy", name: "workbuddy", path: "~/.workbuddy" },
  ]

  const DEFAULTS = {
    k: 8,
    chunkSize: 1800,
    chunkOverlap: 200,
    minScore: 0,
    days: 0,
    embedModel: "siliconflow/BAAI/bge-m3",
    embedUrl: "http://127.0.0.1:3425/v1",
    sources: Object.fromEntries(AGENTS.map((a) => [a.id, true])),
  }

  // 与 lib/config.mjs 的 sanitize 一致：编号越小越先被写进 options。
  const LIMITS = {
    k: [1, 50],
    minScore: [0, 0.99],
    days: [0, 3650],
    chunkSize: [400, 6000],
    chunkOverlap: [0, 1000],
  }

  // 页面分四组画；label/hint 是 i18n 的键，unit 只在数字框右侧出现。
  const GROUPS = [
    {
      id: "recall",
      fields: [
        { key: "k", label: "field.k", kind: "int", unit: "unit.hits", hint: "field.k.hint" },
        { key: "minScore", label: "field.minScore", kind: "num", unit: "", hint: "field.minScore.hint" },
        { key: "days", label: "field.days", kind: "int", unit: "unit.days", hint: "field.days.hint" },
      ],
    },
    {
      id: "chunk",
      fields: [
        { key: "chunkSize", label: "field.chunkSize", kind: "int", unit: "unit.chars", hint: "field.chunkSize.hint" },
        { key: "chunkOverlap", label: "field.chunkOverlap", kind: "int", unit: "unit.chars", hint: "field.chunkOverlap.hint" },
      ],
    },
    {
      id: "embed",
      fields: [
        { key: "embedModel", label: "field.embedModel", kind: "text", wide: true, hint: "field.embedModel.hint" },
        { key: "embedUrl", label: "field.embedUrl", kind: "text", wide: true, hint: "field.embedUrl.hint" },
      ],
    },
  ]

  root.MemoryPageSchema = { AGENTS, DEFAULTS, LIMITS, GROUPS }
})(globalThis)
