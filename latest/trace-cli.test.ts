import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"

function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "sparrow-trace-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const root = join(cwd, ".sparrow", "v0.8")
  const invoke = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "run.ts"), ...args],
    { cwd, env: {}, encoding: "utf8", timeout: 10000 })
  function cli(...args: string[]) {
    const result = invoke(...args)
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  return { cwd, root, cli, invoke }
}

function runId(output: string) {
  const run = output.match(/^Run: ([a-f0-9]{16})$/m)
  assert.ok(run, output)
  return run[1]
}

function snapshot(path: string) {
  const { ino, mtimeNs, ctimeNs } = statSync(path, { bigint: true })
  return { ino, mtimeNs, ctimeNs, contents: readFileSync(path) }
}

test("回放审批前后的记录，不泄露正文或执行写入", t => {
  const { root, cli } = setup(t)
  const output = cli("--ask")
  const id = runId(output)
  assert.match(output, new RegExp(`^Trace: node .+ --trace ${id}$`, "m"))
  const dir = join(root, id)
  const database = join(dir, "state.sqlite")
  const note = join(dir, "note.txt")
  const answer = join(dir, "answer.txt")
  const receipt = join(dir, ".write-4")
  const original = snapshot(note)
  const code = original.contents.toString("utf8")
  assert.ok(code)
  const beforeApproval = snapshot(database)

  const pending = cli("--trace", id)
  assert.match(pending, /read_file\(note\.txt\)/)
  assert.match(pending, /write_file\(answer\.txt\)/)
  assert.match(pending, /等待审批 #4\b/)
  assert.match(pending, /模型回复 2\b/)
  assert.match(pending, /工具结果 1\b/)
  assert.ok(!pending.includes(code))
  assert.equal(cli("--trace", id), pending)
  assert.deepEqual(snapshot(database), beforeApproval)
  assert.deepEqual(snapshot(note), original)
  assert.equal(existsSync(answer), false)
  assert.equal(existsSync(receipt), false)

  cli("--approve", id, "4")
  const afterApproval = snapshot(database)
  const approved = cli("--trace", id)
  assert.match(approved, /已批准/)
  assert.match(approved, /最终回复/)
  assert.match(approved, /工具结果 2\b/)
  assert.ok(!approved.includes(code))
  rmSync(answer)
  assert.equal(cli("--trace", id), approved)
  assert.equal(existsSync(answer), false)
  assert.deepEqual(snapshot(database), afterApproval)
  assert.deepEqual(snapshot(note), original)
})

test("只授权读代码和数据库，也能回放循环任务，展示拦截结果但隐藏短码", t => {
  const { root, cli, cwd } = setup(t)
  const id = runId(cli("--loop"))
  const code = readFileSync(join(root, id, "note.txt"), "utf8")
  assert.ok(code)

  const output = cli("--trace", id)
  assert.match(output, /DENIED/)
  assert.match(output, /REPEATED_READ/)
  assert.match(output, /工具结果 5\b/)
  assert.ok(!output.includes(code))

  // 不给任务文件的读取权限，也不给任何写入和启动子进程的权限。
  const db = realpathSync(join(root, id, "state.sqlite"))
  const replay = spawnSync(process.execPath, [
    "--permission", `--allow-fs-read=${import.meta.dirname}`, `--allow-fs-read=${db}`,
    join(import.meta.dirname, "run.ts"), "--trace", id,
  ], { cwd, env: {}, encoding: "utf8", timeout: 10000 })
  assert.equal(replay.status, 0, replay.stderr)
  assert.equal(replay.stdout, output)
})

test("回放参数错误或任务不存在时退出，不创建任务", t => {
  const { cwd, invoke } = setup(t)
  const missing = "0123456789abcdef"
  const cases: [args: string[], error: RegExp][] = [
    [[], /Usage:.*--trace/],
    [["not-a-run-id"], /Usage:.*--trace/],
    [[missing.toUpperCase()], /Usage:.*--trace/],
    [[missing], /Run not found/],
    [[missing, "extra"], /Usage:.*--trace/],
  ]
  for (const [args, error] of cases) {
    const result = invoke("--trace", ...args)
    assert.ifError(result.error)
    assert.ok(typeof result.status === "number" && result.status > 0, result.stdout)
    assert.match(result.stderr, error)
    assert.deepEqual(readdirSync(cwd), [])
  }
})
