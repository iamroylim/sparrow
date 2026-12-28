import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"

const copied = /✓ note\.txt = answer\.txt/

function ask(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "sparrow-ask-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cli = (...args: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, "run.ts"), ...args],
    { cwd, env: {}, encoding: "utf8", stdio: "pipe", timeout: 10000 })
  const output = cli("--ask")
  const run = output.match(/^Run: ([a-f0-9]{16})$/m)
  assert.ok(run, output)
  const id = run[1]
  const dir = join(cwd, ".sparrow", "v0.8", id)
  const code = readFileSync(join(dir, "note.txt"), "utf8")
  assert.ok(code)
  const answer = join(dir, "answer.txt")
  const preview = `Pending write #4: ${JSON.stringify({ name: "answer.txt", text: code })}`
  function assertPending(stdout: string) {
    assert.ok(stdout.split("\n").includes(preview), stdout)
    assert.match(stdout, new RegExp(`^Approve: node .+ --approve ${id} 4$`, "m"))
    assert.match(stdout, new RegExp(`^Reject: node .+ --reject ${id} 4$`, "m"))
    assert.doesNotMatch(stdout, copied)
    assertUnwritten()
  }
  function assertUnwritten() {
    assert.equal(existsSync(answer), false)
    assert.equal(existsSync(join(dir, ".write-4")), false)
  }
  function assertInvalidDecision(decision: "--approve" | "--reject", position: string) {
    assert.throws(() => cli(decision, id, position), error =>
      error instanceof Error && "status" in error && typeof error.status === "number" && error.status > 0)
  }
  assertPending(output)
  return { cli, id, code, answer, assertPending, assertUnwritten, assertInvalidDecision }
}

test("写入等待批准，恢复重复展示预览，批准后只写一次", t => {
  const { cli, id, code, answer, assertPending, assertInvalidDecision } = ask(t)
  assertPending(cli("--resume", id))
  assertInvalidDecision("--approve", "3")
  assertInvalidDecision("--reject", "5")
  assertPending(cli("--resume", id))

  assert.match(cli("--approve", id, "4"), copied)
  const before = statSync(answer, { bigint: true })
  assert.equal(readFileSync(answer, "utf8"), code)

  cli("--resume", id)
  const after = statSync(answer, { bigint: true })
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeNs, before.mtimeNs)
  assert.equal(readFileSync(answer, "utf8"), code)
  assertInvalidDecision("--approve", "4")
  assertInvalidDecision("--reject", "4")
})

test("拒绝写入后，恢复仍没有目标文件或写入凭证", t => {
  const { cli, id, assertUnwritten, assertInvalidDecision } = ask(t)
  const rejected = cli("--reject", id, "4")
  assert.match(rejected, /拒绝|rejected/i)
  assert.doesNotMatch(rejected, copied)
  assertUnwritten()

  assertInvalidDecision("--reject", "4")
  assertInvalidDecision("--approve", "4")
  assert.doesNotMatch(cli("--resume", id), copied)
  assertUnwritten()
})
