import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { run, type Call, type Reply } from "./agent.ts"
import { openRun } from "./session.ts"

function workspace(t: TestContext, maxTurns?: number) {
  const dir = mkdtempSync(join(tmpdir(), "sparrow-resume-"))
  let session = openRun(dir, {
    task: "test", maxTurns,
    writable: ["first.txt", "second.txt", "third.txt", "a.txt", "b.txt", "done.txt", "late.txt"],
  })
  t.after(() => {
    session.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function reopen() {
    session.close()
    session = openRun(dir)
    return session
  }
  return { dir, session, reopen }
}

function write(id: string, name: string): Call {
  return { id, type: "function", function: { name: "write_file", arguments: JSON.stringify({ name, text: id }) } }
}

function batch(...tool_calls: Call[]): Reply {
  return { role: "assistant", content: null, tool_calls }
}

const finished: Reply = { role: "assistant", content: "finished" }

test("恢复未完成的一轮，只补齐缺失结果并按原顺序回传", async t => {
  const { dir, session, reopen } = workspace(t)
  const reply = batch(write("b", "first.txt"), write("a", "second.txt"), write("c", "third.txt"))
  for await (const message of run(session, async messages => {
    assert.equal(messages.length, 1)
    return reply
  })) {
    if (message.role === "tool") break
  }
  const first = join(dir, "first.txt")
  assert.equal(readFileSync(first, "utf8"), "b")
  assert.equal(existsSync(join(dir, "second.txt")), false)
  assert.equal(existsSync(join(dir, "third.txt")), false)
  rmSync(first)

  const trace = await Array.fromAsync(run(reopen(), async messages => {
    assert.deepEqual(messages.slice(-4), [reply,
      { role: "tool", tool_call_id: "b", content: "Created first.txt" },
      { role: "tool", tool_call_id: "a", content: "Created second.txt" },
      { role: "tool", tool_call_id: "c", content: "Created third.txt" },
    ])
    return finished
  }))
  assert.deepEqual(trace.map(m => m.role === "tool" ? m.tool_call_id : m.content), ["a", "c", "finished"])
  assert.equal(existsSync(first), false)
  assert.equal(readFileSync(join(dir, "second.txt"), "utf8"), "a")
  assert.equal(readFileSync(join(dir, "third.txt"), "utf8"), "c")
})

test("跨轮复用调用 ID，恢复后仍执行新一轮的调用", async t => {
  const { dir, session, reopen } = workspace(t)
  const first = batch(write("same", "first.txt"))
  const second = batch(write("same", "second.txt"))
  const iterator = run(session, async messages => messages.length === 1 ? first : second)
  await iterator.next()
  await iterator.next()
  assert.deepEqual((await iterator.next()).value, second)
  await iterator.return(undefined)

  assert.deepEqual(await Array.fromAsync(run(reopen(), async () => finished)), [
    { role: "tool", tool_call_id: "same", content: "Created second.txt" }, finished,
  ])
  assert.equal(readFileSync(join(dir, "second.txt"), "utf8"), "same")
})

test("恢复后仍受原轮数上限约束", async t => {
  const { dir, session, reopen } = workspace(t, 1)
  const iterator = run(session, async () => batch(write("a", "late.txt")))
  await iterator.next()
  await iterator.return(undefined)
  await assert.rejects(Array.fromAsync(run(reopen(), async () => assert.fail("unexpected model call"))), /Turn limit/)
  assert.equal(existsSync(join(dir, "late.txt")), false)
})

test("恢复已完成的任务不会请求模型、重跑工具或产出消息", async t => {
  const { dir, session, reopen } = workspace(t)
  const path = join(dir, "done.txt")
  await Array.fromAsync(run(session, async messages => messages.length === 1 ? batch(write("a", "done.txt")) : finished))
  rmSync(path)
  assert.deepEqual(await Array.fromAsync(run(reopen(), async () => assert.fail("unexpected model call"))), [])
  assert.equal(existsSync(path), false)
})

test("同一会话只能有一个运行中的循环，提前结束后可以接着跑", async t => {
  const { session } = workspace(t)
  const first = run(session, async () => batch(write("a", "a.txt"), write("b", "b.txt")))
  await first.next()
  await first.next()
  await assert.rejects(run(session, async () => finished).next(), /already running/)
  await first.return(undefined)
  const trace = await Array.fromAsync(run(session, async () => finished))
  assert.deepEqual(trace.map(m => m.content), ["Created b.txt", "finished"])
})
