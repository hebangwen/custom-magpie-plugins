import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

import { OverleafPlugin, _internal } from "../index.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const plugin = await OverleafPlugin()

// ---- the surface -------------------------------------------------------------

test("the plugin offers the 11 tools an agent works with", () => {
  assert.deepEqual(Object.keys(plugin.tool).sort(), [
    "comments",
    "compile",
    "download",
    "edit",
    "log",
    "projects",
    "read",
    "search",
    "status",
    "tree",
    "write",
  ])
  for (const [name, tool] of Object.entries(plugin.tool)) {
    assert.equal(typeof tool.execute, "function", name)
    assert.ok(tool.description.length > 20, `${name} needs a description an agent can act on`)
    assert.equal(tool.args.type, "object", name)
  }
})

test("magpie's name for each tool is overleaf_<tool>, inside 64 characters", () => {
  for (const name of Object.keys(plugin.tool)) assert.ok(`overleaf_${name}`.length <= 64)
})

test("write tools require the revision a read hands out", () => {
  assert.deepEqual(plugin.tool.write.args.required, ["project", "path", "revision", "content"])
  assert.deepEqual(plugin.tool.edit.args.required, ["project", "path", "revision", "edits"])
  assert.deepEqual(plugin.tool.read.args.required, ["project", "path"])
  assert.deepEqual(plugin.tool.log.args.required, ["project"], "the buildRef is remembered, so not required")
})

// ---- no external command, no dependency --------------------------------------

test("the plugin needs nothing installed beside Node", () => {
  const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"))
  assert.equal(pkg.dependencies, undefined, "a dependency would defeat the point")
  assert.equal(pkg.optionalDependencies, undefined)

  const sources = [
    readFileSync(join(here, "..", "index.mjs"), "utf8"),
    ...readdirSync(join(here, "..", "lib")).map((file) => readFileSync(join(here, "..", "lib", file), "utf8")),
  ]
  for (const source of sources) {
    assert.ok(!/child_process/.test(source), "nothing may shell out")
    assert.ok(!/from "overleaf-web-mcp"|from 'overleaf-web-mcp'/.test(source), "no external package is imported")
    assert.ok(!/\bexecFile\b|\bspawn\(/.test(source), "no process spawning")
    assert.ok(!/require\(/.test(source), "ESM only")
  }
})

// ---- configuration -----------------------------------------------------------

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "overleaf-home-"))
  const saved = { HOME: process.env.HOME, JAR: process.env.OVERLEAF_COOKIE_JAR_FILE, SESSION: process.env.OVERLEAF_SESSION }
  process.env.HOME = home
  delete process.env.OVERLEAF_COOKIE_JAR_FILE
  delete process.env.OVERLEAF_SESSION
  _internal.resetClient()
  try {
    return fn(home)
  } finally {
    for (const [name, value] of [
      ["HOME", saved.HOME],
      ["OVERLEAF_COOKIE_JAR_FILE", saved.JAR],
      ["OVERLEAF_SESSION", saved.SESSION],
    ]) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    _internal.resetClient()
    rmSync(home, { recursive: true, force: true })
  }
}

test("the plugin looks for its session in the places it documents", () => {
  const candidates = _internal.authSources()
  assert.equal(candidates[0].path, `${_internal.pluginHome()}/cookies.txt`)
  assert.ok(candidates.some((source) => source.path?.endsWith("/Library/Application Support/overleaf-web-mcp/cookies.txt")), "the previous CLI's jar still works")
  assert.ok(candidates.some((source) => source.path?.endsWith("/session.txt")))
})

test("an env var jar wins over the files on disk", () => {
  withHome((home) => {
    process.env.OVERLEAF_COOKIE_JAR_FILE = "/tmp/somewhere-else.txt"
    assert.equal(_internal.authSources()[0].path, "/tmp/somewhere-else.txt")
    assert.ok(home)
  })
})

test("a bare session file is read as the session cookie", () => {
  withHome((home) => {
    const dir = `${home}/.config/magpie/overleaf`
    mkdirSync(dir, { recursive: true })
    writeFileSync(`${dir}/session.txt`, "overleaf_session2=s%3Aabcd\n")
    const jar = _internal.loadAuth()
    assert.equal(jar.header("https://www.overleaf.com/project"), "overleaf_session2=s%3Aabcd")
  })
})

test("no session anywhere is refused with the two ways to give it one", () => {
  withHome(() => {
    assert.throws(
      () => _internal.loadAuth(),
      (error) =>
        error.code === "AUTH_EXPIRED" &&
        /session\.txt/.test(error.message) &&
        /cookies\.txt/.test(error.message) &&
        /overleaf_session2/.test(error.message),
    )
  })
})

// ---- project resolution ------------------------------------------------------

const projects = [
  { id: "6b16a865ca4bee015d883e8c", name: "resume", accessLevel: "owner", lastUpdated: "2026-12-08T11:17:53.440Z" },
  { id: "6b16a865ca4bee015d883e8d", name: "resume-backup", accessLevel: "owner", lastUpdated: "2026-11-01T01:00:00.000Z" },
]

async function withFakeClient(fake, fn) {
  _internal.setClient(fake)
  try {
    // Awaited inside the try: returning the promise would reset the client
    // before the test body ever ran.
    return await fn()
  } finally {
    _internal.resetClient()
  }
}

test("a project name is resolved to its id, an exact match first", async () => {
  await withFakeClient({ listProjects: async () => ({ projects, totalMatched: 2, totalProjects: 2 }) }, async () => {
    assert.deepEqual(await _internal.resolveProject("resume"), { id: "6b16a865ca4bee015d883e8c", name: "resume" })
    assert.deepEqual(await _internal.resolveProject("6b16a865ca4bee015d883e8c"), { id: "6b16a865ca4bee015d883e8c", name: "" })
  })
})

test("a name that matches several projects fails with the candidates", async () => {
  await withFakeClient({ listProjects: async () => ({ projects, totalMatched: 2, totalProjects: 2 }) }, async () => {
    await assert.rejects(
      () => _internal.resolveProject("resu"),
      (error) => error.code === "INVALID_ARGUMENT" && /匹配到 2 个项目/.test(error.message) && /resume-backup/.test(error.message),
    )
  })
})

test("a name that matches nothing lists what does exist", async () => {
  await withFakeClient(
    {
      listProjects: async ({ query }) => ({ projects: query ? [] : projects, totalMatched: 0, totalProjects: 2 }),
    },
    async () => {
      await assert.rejects(
        () => _internal.resolveProject("不存在的项目"),
        (error) => /找不到叫「不存在的项目」的项目/.test(error.message) && /- resume {2}id=/.test(error.message),
      )
    },
  )
})

// ---- what a failure says -----------------------------------------------------

test("an expired session is reported with where to put a new one", async () => {
  await withFakeClient(
    {
      listProjects: async () => {
        throw Object.assign(new Error("Overleaf 说这份会话无效。"), { code: "AUTH_EXPIRED" })
      },
    },
    async () => {
      await assert.rejects(
        () => plugin.tool.projects.execute({}),
        (error) => /Overleaf 会话无效或已过期/.test(error.message) && /session\.txt/.test(error.message),
      )
    },
  )
})

test("a conflict sends the agent back to read the new revision", async () => {
  await withFakeClient(
    {
      listProjects: async () => ({ projects, totalMatched: 2, totalProjects: 2 }),
      writeFile: async () => {
        throw Object.assign(new Error("文档被改过了"), { code: "REVISION_CONFLICT" })
      },
    },
    async () => {
      await assert.rejects(
        () => plugin.tool.edit.execute({ project: "resume", path: "a.tex", revision: "r", edits: [{ oldText: "a", newText: "b" }] }),
        (error) => /被改过了/.test(error.message) && /重新读一次/.test(error.message),
      )
    },
  )
})

// ---- what an answer looks like ----------------------------------------------

test("projects lists one line each, with the id to copy", () => {
  const text = _internal.fmtProjects({ projects, totalMatched: 2, totalProjects: 2 }, "resume")
  assert.match(text, /^2 个项目（匹配「resume」）\n/)
  assert.match(text, /- resume {2}id=6b16a865ca4bee015d883e8c {2}owner {2}更新 2026-12-08/)
})

test("tree marks the root document and reports the compiler and access", () => {
  const text = _internal.fmtTree(
    {
      entities: [
        { id: "1", path: "resume.cls", type: "doc" },
        { id: "2", path: "main.tex", type: "doc" },
        { id: "3", path: "fig.png", type: "file" },
      ],
      rootDocPath: "main.tex",
      compiler: "xelatex",
      imageName: "texlive-full:2026.1",
      permissionsLevel: "owner",
    },
    "resume",
  )
  assert.match(text, /编译器 xelatex（texlive-full:2026\.1） · 主文档 main\.tex · 权限 owner/)
  assert.match(text, /\* main\.tex/)
  assert.match(text, /fig\.png {2}\(file\)/)
})

test("a read shows the text and the revision a write needs", () => {
  const text = _internal.fmtRead({ content: "a\nb\nc", revision: "REV", newline: "LF" }, "main.tex")
  assert.match(text, /path=main\.tex · 3 行 · 换行 LF/)
  assert.match(text, /revision=REV/)
  assert.match(text, /────────\na\nb\nc$/)
})

test("a write says which revision to carry on with", () => {
  const text = _internal.fmtWrite({ revision: "NEW", writeMode: "untracked" }, "resume.cls", { edits: 2 })
  assert.match(text, /resume\.cls 已写入（应用了 2 处替换 · untracked）/)
  assert.match(text, /revision=NEW/)
})

test("a compile reports pages, errors, the saved PDF, and how to read the log", () => {
  const text = _internal.fmtCompile(
    {
      status: "success",
      buildId: "b1",
      rootFilePath: "main.tex",
      buildRef: "ref-1",
      stats: { "latex-runs": 1 },
      summary: { status: "success", errorCount: 0, warningCount: 0, errors: [], warnings: [], pageCount: 1, logRead: true },
      download: { localPath: "/tmp/resume.pdf", sizeBytes: 122291 },
    },
    "resume（id）",
    "/tmp/resume.pdf",
  )
  assert.match(text, /编译成功 · 1 页 · 0 error \/ 0 warning · 1 次 latex 运行/)
  assert.match(text, /主文档 main\.tex · build b1/)
  assert.match(text, /PDF 已保存到 \/tmp\/resume\.pdf（119 KB）/)
  assert.match(text, /overleaf_log/)
  assert.ok(!/buildRef=/.test(text), "the opaque buildRef stays out of the context")
})

test("a failed compile lists errors with file and line, and warns when the log was unreadable", () => {
  const text = _internal.fmtCompile(
    {
      status: "failure",
      rootFilePath: "main.tex",
      summary: {
        status: "failure",
        errorCount: 2,
        warningCount: 1,
        errors: [
          { file: "main.tex", line: 20, message: "Undefined control sequence \\foo" },
          { file: "resume.cls", line: 88, message: "Missing $ inserted" },
        ],
        warnings: [{ file: "resume.cls", line: 12, message: "Overfull \\hbox" }],
        logRead: false,
      },
    },
    "resume",
    "",
  )
  assert.match(text, /编译失败 · 2 error \/ 1 warning/)
  assert.match(text, /- main\.tex:20: Undefined control sequence/)
  assert.match(text, /- resume\.cls:88: Missing \$ inserted/)
  assert.match(text, /- resume\.cls:12: Overfull/)
})

test("search shows file:line:column and says when the list is cut", () => {
  const text = _internal.fmtSearch(
    {
      matches: [{ filePath: "resume-edge.tex", line: 22, column: 34, preview: "\\item BM1684X 上 prefill 859.76 tok/s" }],
      totalMatches: 4,
      filesSearched: 2,
      truncated: true,
    },
    "BM1684X",
  )
  assert.match(text, /「BM1684X」命中 4 处（这里列 1 处） · 扫了 2 个文件 · 结果已截断/)
  assert.match(text, /resume-edge\.tex:22:34 {2}\\item/)
})

test("log without errors says so instead of printing an empty log", () => {
  assert.match(_internal.fmtLog({ errorLines: [], log: "" }, "resume"), /没有 LaTeX 错误/)
})

test("status tells the session's expiry and that nothing needs installing", () => {
  const text = _internal.fmtStatus({
    authenticated: true,
    baseUrl: "https://www.overleaf.com",
    userId: "5f2b",
    projectCount: 1,
    sessionExpiresAt: "2026-12-13T14:49:31.000Z",
  })
  assert.match(text, /已登录 Overleaf · https:\/\/www\.overleaf\.com/)
  assert.match(text, /用户 5f2b · 1 个项目 · 会话有效到 2026-12-13/)
  assert.match(text, /写回 jar/)
})

test("an unauthenticated status says exactly where to put the cookie", () => {
  const text = _internal.fmtStatus({ authenticated: false })
  assert.match(text, /还没登录 Overleaf/)
  assert.match(text, /session\.txt/)
  assert.match(text, /overleaf_session2=/)
})

test("the hint for each failure code is the sentence an agent needs", () => {
  assert.match(_internal.hintOf("REVISION_CONFLICT"), /重新读一次/)
  assert.match(_internal.hintOf("OUTCOME_UNKNOWN"), /先读一次确认/)
  assert.match(_internal.hintOf("AUTH_EXPIRED"), /session\.txt/)
  assert.equal(_internal.hintOf("SOMETHING_NEW"), "")
})