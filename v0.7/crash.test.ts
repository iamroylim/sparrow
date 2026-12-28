import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { run } from "./agent.ts"
import { demoModel } from "./demo.ts"
import { openRun } from "./session.ts"
import { execute } from "./tools.ts"

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sparrow-crash-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

for (const ask of [false, true]) test(`${ask ? "批准" : "直接"}写入后、记录结果前收到 SIGKILL，恢复能认出本次写入`, async t => {
  const dir = workspace(t)
  writeFileSync(join(dir, "note.txt"), "sparrow")
  // 在子进程里拦住 append。写文件工具已返回，SQLite 里还缺这次调用的结果。
  // 此时用 SIGKILL 终止子进程，确保恢复逻辑不依赖退出前执行 finally。
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { run } from "./agent.ts"
    import { demoModel } from "./demo.ts"
    import { openRun } from "./session.ts"
    const session = openRun(process.env.DIR, { task: "copy", writable: ["answer.txt"], askBeforeWrite: ${ask} })
    if (session.settings.askBeforeWrite) {
      await Array.fromAsync(run(session, demoModel))
      session.approvals.decide(4, "approve")
    }
    const append = session.append
    session.append = message => {
      if (message.tool_call_id === "write") process.kill(process.pid, "SIGKILL")
      append(message)
    }
    await Array.fromAsync(run(session, demoModel))
  `], { cwd: import.meta.dirname, env: { DIR: dir }, encoding: "utf8" })
  assert.equal(child.signal, "SIGKILL", child.stderr)
  const path = join(dir, "answer.txt")
  const before = statSync(path, { bigint: true })
  const session = openRun(dir)
  t.after(() => session.close())
  assert.deepEqual(session.messages.map(m => m.role), ["user", "assistant", "tool", "assistant"])

  const trace = await Array.fromAsync(run(session, demoModel))
  assert.deepEqual(trace.map(m => m.content), ["Created answer.txt", "It works!"])
  const after = statSync(path, { bigint: true })
  // 只检查内容会漏掉「又写了一遍相同的短码」。再比文件编号和修改时间，检查是否被替换或重写。
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeNs, before.mtimeNs)
  assert.equal(readFileSync(path, "utf8"), "sparrow")
})

test("内容相同的已有文件也不能当成本次写入", t => {
  const dir = workspace(t)
  writeFileSync(join(dir, "answer.txt"), "sparrow")
  const args = JSON.stringify({ name: "answer.txt", text: "sparrow" })
  const result = execute(dir, { type: "function", id: "x", function: { name: "write_file", arguments: args } }, 2)
  assert.equal(result, "Error: EEXIST")
})

test("同一个任务不能同时被两个运行时接管", t => {
  const dir = workspace(t)
  assert.throws(() => openRun(dir), /Run not found/)
  const active = openRun(dir, { task: "copy" })
  try {
    assert.throws(() => openRun(dir), /locked/)
  } finally {
    active.close()
  }
  openRun(dir).close()
})

test("CLI 暂停后跨进程恢复，已完成时只展示保存的回答", t => {
  const cwd = workspace(t)
  const cli = (...args: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, "run.ts"), ...args],
    { cwd, encoding: "utf8" })
  const paused = cli("--pause")
  const id = paused.match(/^Run: (\w+)$/m)![1]
  assert.match(paused, /read_file/)
  assert.doesNotMatch(paused, /write_file/)
  const resumed = cli("--resume", id)
  assert.doesNotMatch(resumed, /read_file/)
  assert.match(resumed, /write_file/)
  assert.match(resumed, /✓ note.txt = answer.txt/)
  const completed = cli("--resume", id)
  assert.match(completed, /Agent \(saved\): It works!/)
  assert.doesNotMatch(completed, /read_file|write_file/)
})

test("恢复按实际写入的 UTF-8 字节核对内容", t => {
  const dir = workspace(t)
  const args = JSON.stringify({ name: "answer.txt", text: "\ud800" })
  const call = { type: "function" as const, id: "a", function: { name: "write_file", arguments: args } }
  assert.equal(execute(dir, call, 2), "Created answer.txt")
  assert.equal(execute(dir, call, 2), "Created answer.txt")
})

test("工具写完却迟迟不退出，超时后恢复仍能认出原文件", t => {
  // 只改临时副本，让真实工具在写完之后卡住，避免给运行时代码添加测试开关。
  const cwd = workspace(t)
  for (const file of readdirSync(import.meta.dirname)) {
    if (file === "package.json" || (file.endsWith(".ts") && !file.endsWith(".test.ts"))) {
      copyFileSync(join(import.meta.dirname, file), join(cwd, file))
    }
  }
  const cli = (...args: string[]) => execFileSync(process.execPath, ["run.ts", ...args], {
    cwd, encoding: "utf8", env: { SPARROW_PARENT_MARKER: "parent" }, stdio: "pipe", timeout: 10000,
  })
  const id = cli("--pause").match(/^Run: (\w+)$/m)![1]
  const dir = join(cwd, ".sparrow", "v0.7", id)
  const worker = join(cwd, "worker.ts")
  const original = readFileSync(worker, "utf8")
  writeFileSync(worker, original + `
    if (process.env.SPARROW_PARENT_MARKER || process.permission.has("fs.read", "state.sqlite")) process.exit(9)
    setInterval(() => {}, 1000)
  `)
  assert.throws(() => cli("--resume", id), /Tool timed out/)
  const path = join(dir, "answer.txt")
  const before = statSync(path, { bigint: true })
  const session = openRun(dir)
  session.close()
  assert.deepEqual(session.messages.map(m => m.role), ["user", "assistant", "tool", "assistant"])

  writeFileSync(worker, original)
  assert.match(cli("--resume", id), /✓ note.txt = answer.txt/)
  const after = statSync(path, { bigint: true })
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeNs, before.mtimeNs)
})
