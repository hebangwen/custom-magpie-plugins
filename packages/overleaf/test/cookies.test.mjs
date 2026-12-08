import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { CookieJar } from "../lib/cookies.mjs"

const soon = Math.floor(Date.now() / 1000) + 3600

const jarText = [
  "# Netscape HTTP Cookie File",
  "# Kept by magpie's overleaf plugin",
  `#HttpOnly_.overleaf.com\tTRUE\t/\tTRUE\t${soon}\tdeviceHistory\tabc123`,
  `#HttpOnly_.overleaf.com\tTRUE\t/\tTRUE\t${soon}\toverleaf_session2\ts%3Axyz`,
  `.overleaf.com\tTRUE\t/\tFALSE\t${soon}\tplainCookie\tv1`,
  "",
].join("\n")

function withJarFile(content, fn) {
  const dir = mkdtempSync(join(tmpdir(), "overleaf-jar-"))
  const file = join(dir, "cookies.txt")
  writeFileSync(file, content)
  try {
    return fn(file, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("a Netscape jar is read, including its #HttpOnly_ lines", () => {
  withJarFile(jarText, (file) => {
    const jar = CookieJar.load(file)
    assert.equal(jar.size, 3)
    assert.equal(jar.file, file)
    assert.ok(jar.header("https://www.overleaf.com/project").includes("overleaf_session2=s%3Axyz"))
    assert.ok(jar.header("https://www.overleaf.com/project").includes("deviceHistory=abc123"))
  })
})

test("only cookies that apply to the URL are sent", () => {
  withJarFile(jarText, (file) => {
    const jar = CookieJar.load(file)
    assert.equal(jar.header("https://example.com/"), "", "another host gets nothing")
    assert.ok(jar.header("https://www.overleaf.com/").includes("overleaf_session2="), "the domain covers subdomains")
    // The plain cookie is marked insecure, so https still gets it; a secure one
    // must not be sent over http.
    assert.ok(jar.header("http://www.overleaf.com/").includes("plainCookie=v1"))
    assert.ok(!jar.header("http://www.overleaf.com/").includes("overleaf_session2="), "an httponly+secure cookie stays on https")
  })
})

test("an expired cookie is dropped", () => {
  const past = Math.floor(Date.now() / 1000) - 60
  const text = `#HttpOnly_.overleaf.com\tTRUE\t/\tTRUE\t${past}\toverleaf_session2\told\n`
  withJarFile(text, (file) => {
    const jar = CookieJar.load(file)
    assert.equal(jar.size, 1, "the row is kept on disk")
    assert.equal(jar.header("https://www.overleaf.com/"), "", "but never sent")
  })
})

test("a Set-Cookie from Overleaf replaces the cookie of the same name", () => {
  withJarFile(jarText, (file) => {
    const jar = CookieJar.load(file)
    const expires = new Date(Date.now() + 5 * 24 * 3600 * 1000).toUTCString()
    const changed = jar.merge([`overleaf_session2=newer; path=/; expires=${expires}; HttpOnly; Secure`], new URL("https://www.overleaf.com/project"))
    assert.equal(changed, true)
    assert.equal(jar.size, 3, "replaced, not appended")
    assert.ok(jar.header("https://www.overleaf.com/").includes("overleaf_session2=newer"))
    assert.ok(jar.expiryOf("overleaf_session2") > Date.now())
  })
})

test("a write-back round-trips through the same file with owner-only mode", () => {
  withJarFile(jarText, (file) => {
    const jar = CookieJar.load(file)
    jar.merge(["overleaf_session2=refreshed; path=/; HttpOnly"], new URL("https://www.overleaf.com/project"))
    assert.equal(jar.persist(), true)

    const reread = CookieJar.load(file)
    assert.equal(reread.size, 3)
    assert.ok(reread.header("https://www.overleaf.com/").includes("overleaf_session2=refreshed"))
    assert.equal(statSync(file).mode & 0o777, 0o600, "the session file is not world readable")
    assert.ok(readFileSync(file, "utf8").startsWith("# Netscape HTTP Cookie File"))
  })
})

test("a jar that cannot be written is not an error for the process that holds it", () => {
  const jar = CookieJar.load("/nonexistent/nowhere/cookies.txt")
  assert.equal(jar, undefined)
  const inMemory = CookieJar.fromSession("  abc  ", "https://www.overleaf.com")
  assert.equal(inMemory.persist(), false)
  assert.equal(inMemory.header("https://www.overleaf.com/"), "overleaf_session2=abc")
})

test("a bare session value becomes a working cookie", () => {
  const jar = CookieJar.fromSession("s%3Asecret", "https://www.overleaf.com")
  assert.equal(jar.size, 1)
  assert.equal(jar.header("https://www.overleaf.com/project"), "overleaf_session2=s%3Asecret")
})