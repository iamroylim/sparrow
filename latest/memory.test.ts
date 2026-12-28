import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test, type TestContext } from "node:test"

function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "sparrow-memory-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  return cwd
}

function cli(cwd: string, ...args: string[]) {
  return execFileSync(process.execPath, [join(import.meta.dirname, "run.ts"), ...args], {
    cwd, encoding: "utf8", env: {}, stdio: "pipe", timeout: 10_000,
  })
}

function memory(cwd: string, ...args: string[]) {
  const log = cli(cwd, ...args)
  assert.doesNotMatch(log, /^Run:/m)
  return log
}

test("语言偏好跨进程保留、按目录隔离，并可覆盖和清除", t => {
  const cwd = setup(t)
  const other = setup(t)
  memory(cwd, "--remember", "zh")
  assert.match(memory(cwd, "--memory"), /\bzh\b/)
  assert.match(memory(other, "--memory"), /\bunset\b/)
  assert.match(cli(cwd), /^Agent: 复制完成！$/m)

  memory(cwd, "--remember", "en")
  assert.match(memory(cwd, "--memory"), /\ben\b/)
  assert.match(cli(cwd, "--loop"), /^Agent: Copy complete!$/m)
  memory(cwd, "--forget")
  assert.match(memory(cwd, "--memory"), /\bunset\b/)
  assert.match(cli(cwd), /^Agent: It works!$/m)
})

test("非法参数不改动已有语言偏好", t => {
  const cwd = setup(t)
  memory(cwd, "--remember", "zh")
  for (const args of [["--remember"], ["--remember", "fr"], ["--remember", "en", "zh"],
    ["--memory", "en"], ["--forget", "zh"]]) {
    assert.throws(() => cli(cwd, ...args), (error: { status?: number }) => (error.status ?? 0) > 0)
    assert.match(memory(cwd, "--memory"), /\bzh\b/)
  }
})

test("修改或清除语言偏好后，恢复仍使用暂停时的偏好", t => {
  const cwd = setup(t)
  memory(cwd, "--remember", "zh")
  for (const [change, reply] of [
    [["--remember", "en"], /^Agent: 复制完成！$/m],
    [["--forget"], /^Agent: Copy complete!$/m],
  ] as const) {
    const log = cli(cwd, "--pause")
    assert.doesNotMatch(log, /^Agent:/m)
    const id = log.match(/^Run: (\S+)$/m)![1]
    memory(cwd, ...change)
    assert.match(cli(cwd, "--resume", id), reply)
  }
})

test("首次保存时如果只创建了空库，新任务仍能按默认设置启动", t => {
  const cwd = setup(t)
  const root = join(cwd, ".sparrow", "v0.9")
  mkdirSync(root, { recursive: true })
  new DatabaseSync(join(root, "memory.sqlite")).close()
  assert.match(memory(cwd, "--memory"), /unset/)
  assert.match(cli(cwd), /^Agent: It works!$/m)
  assert.match(memory(cwd, "--forget"), /unset/)
  memory(cwd, "--remember", "zh")
  assert.match(cli(cwd), /^Agent: 复制完成！$/m)
})

test("偏好值损坏时不启动新任务，旧任务仍能恢复", t => {
  const cwd = setup(t)
  memory(cwd, "--remember", "zh")
  const id = cli(cwd, "--pause").match(/^Run: (\S+)$/m)![1]
  const root = join(cwd, ".sparrow", "v0.9")
  const db = new DatabaseSync(join(root, "memory.sqlite"))
  try {
    db.exec("UPDATE preferences SET value = 'unexpected' WHERE name = 'language'")
  } finally {
    db.close()
  }
  const before = readdirSync(root)
  assert.throws(() => cli(cwd), /Invalid language/)
  assert.deepEqual(readdirSync(root), before)
  assert.match(cli(cwd, "--resume", id), /^Agent: 复制完成！$/m)
  memory(cwd, "--forget")
  assert.match(cli(cwd), /^Agent: It works!$/m)
})
