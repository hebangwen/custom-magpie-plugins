// 分批规则：按条数和字符数切，保持顺序；单条超长也自成一组。
import test from "node:test"
import assert from "node:assert/strict"
import { groupTexts } from "../lib/embed.mjs"

test("按条数和字符数分组，保持顺序", () => {
  assert.deepEqual(groupTexts([]), [])
  const ten = Array.from({ length: 10 }, (_, i) => String(i).padEnd(1000, "x"))
  assert.deepEqual(groupTexts(ten, { maxTexts: 8, maxChars: 12000 }).map((g) => g.length), [8, 2])
  const two = ["a".repeat(7000), "b".repeat(7000), "c"]
  const groups = groupTexts(two, { maxTexts: 8, maxChars: 12000 })
  assert.deepEqual(groups.map((g) => g.length), [1, 2])
  assert.equal(groups[0][0], two[0])
  assert.deepEqual(groups[1], ["b".repeat(7000), "c"])
  assert.deepEqual(groupTexts(["x".repeat(20000)], { maxChars: 12000 }).map((g) => g.length), [1])
})
