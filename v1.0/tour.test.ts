import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"

const matched = /^✓ All four parts match answer\.txt$/m
const parts = ["part1.txt", "part2.txt", "part3.txt", "part4.txt"]

function startTour(t: TestContext, language?: "zh") {
  const cwd = mkdtempSync(join(tmpdir(), "sparrow-tour-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cli = (...args: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, "run.ts"), ...args], {
    cwd, env: {}, encoding: "utf8", stdio: "pipe", timeout: 10_000,
  })
  if (language) cli("--remember", language)

  const output = cli("--tour")
  const id = output.match(/^Run: ([a-f0-9]{16})$/m)?.[1]
  assert.ok(id, output)
  const dir = join(cwd, ".sparrow", "v1.0", id)
  const answer = join(dir, "answer.txt")
  const text = parts.map(name => readFileSync(join(dir, name), "utf8")).join("")
  const pending = `Pending write #10: ${JSON.stringify({ name: "answer.txt", text })}`

  function assertUnwritten() {
    assert.equal(existsSync(answer), false)
    assert.equal(existsSync(join(dir, ".write-10")), false)
  }

  function assertPending(stdout: string) {
    assert.ok(stdout.split("\n").includes(pending), stdout)
    assert.doesNotMatch(stdout, matched)
    assertUnwritten()
  }

  assert.match(output, new RegExp(`^Trace: node .+ --trace ${id}$`, "m"))
  assert.match(output, new RegExp(`^Approve: node .+ --approve ${id} 10$`, "m"))
  assert.match(output, new RegExp(`^Reject: node .+ --reject ${id} 10$`, "m"))
  assertPending(output)
  return { cli, id, answer, text, assertPending, assertUnwritten }
}

test("--tour 等待审批，批准后沿用中文偏好并写入四段短码", t => {
  const { cli, id, answer, text, assertPending } = startTour(t, "zh")
  const pendingTrace = cli("--trace", id)
  assert.match(pendingTrace, /等待审批 #10\b/)
  assert.match(pendingTrace, /工具结果 4 · 沙箱返回 4\b/)
  assertPending(cli("--resume", id))

  cli("--remember", "en")
  const approved = cli("--approve", id, "10")
  assert.match(approved, matched)
  assert.match(approved, /^Agent: 复制完成！$/m)
  assert.equal(readFileSync(answer, "utf8"), text)

  const trace = cli("--trace", id)
  assert.match(trace, /审批 #10 已批准/)
  assert.match(trace, /工具结果 5 · 沙箱返回 5\b/)
  assert.deepEqual(trace.match(/(?:read_file|write_file)\([^)]+\)/g), [
    ...parts.map(name => `read_file(${name})`), "write_file(answer.txt)",
  ])
})

test("--tour 拒绝后没有答案文件或写入凭证", t => {
  const { cli, id, assertUnwritten } = startTour(t)
  const rejected = cli("--reject", id, "10")
  assert.match(rejected, /Write rejected/)
  assert.doesNotMatch(rejected, matched)
  const trace = cli("--trace", id)
  assert.match(trace, /审批 #10 已拒绝/)
  assert.match(trace, /工具结果 5 · 沙箱返回 4\b/)
  assertUnwritten()
})
