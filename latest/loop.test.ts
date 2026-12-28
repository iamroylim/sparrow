import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { run, type Call, type Message, type Reply } from "./agent.ts"
import { openRun } from "./session.ts"

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sparrow-loop-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ["a", "b", "c"]) writeFileSync(join(dir, name + ".txt"), name)
  return dir
}

function reads(...names: string[]): Reply {
  const tool_calls = names.map((name, i): Call => ({
    id: "read-" + i, type: "function",
    function: { name: "read_file", arguments: JSON.stringify({ name: name + ".txt" }) },
  }))
  return { role: "assistant", content: null, tool_calls }
}

const done: Reply = { role: "assistant", content: "done" }

test("同轮换 ID、改 JSON 空格，重启后仍能拦住第三次读取", async t => {
  const dir = setup(t)
  const session = openRun(dir, { task: "read" })
  const batch = reads("a", "a", "a")
  batch.tool_calls![1].function.arguments = '{ "name" : "a.txt" }'
  for await (const message of run(session, async () => batch)) {
    if (message.role === "tool" && message.tool_call_id === "read-1") break
  }
  session.close()
  const resumed = openRun(dir)
  t.after(() => resumed.close())
  const trace = await Array.fromAsync(run(resumed, async () => done))
  assert.match(trace[0].content!, /^Error: REPEATED_READ/)
  assert.deepEqual(trace.slice(1), [done])
})

test("同一个文件换名字仍算重复，内容相同的独立文件仍能读", async t => {
  const dir = setup(t)
  linkSync(join(dir, "a.txt"), join(dir, "alias.txt"))
  writeFileSync(join(dir, "other.txt"), "a")
  const session = openRun(dir, { task: "read" })
  t.after(() => session.close())
  const again = existsSync(join(dir, "A.txt")) ? "A" : "a"
  const trace = await Array.fromAsync(run(session, async history =>
    history.length === 1 ? reads("a", "alias", again, "other") : done))
  assert.deepEqual(trace.slice(1, 3).map(m => m.content), ["a", "a"])
  assert.match(trace[3].content!, /^Error: REPEATED_READ/)
  assert.equal(trace[4].content, "a")
})

test("A B A B 已停滞，拒绝消息也不能让旧文件变成新线索", async t => {
  const session = openRun(setup(t), { task: "read" })
  t.after(() => session.close())
  const trace = await Array.fromAsync(run(session, async history =>
    history.length === 1 ? reads("a", "b", "a", "b", "a", "b") : done))
  assert.deepEqual(trace.slice(1, 5).map(m => m.content), ["a", "b", "a", "b"])
  for (const message of trace.slice(5, 7)) assert.match(message.content!, /^Error: NO_PROGRESS/)
})

test("A B A B 后可以探索 C，新结果清零停滞次数", async t => {
  const session = openRun(setup(t), { task: "read" })
  t.after(() => session.close())
  const trace = await Array.fromAsync(run(session, async history =>
    history.length === 1 ? reads("a", "b", "a", "b", "c", "a") : done))
  assert.deepEqual(trace.slice(1, 7).map(m => m.content), ["a", "b", "a", "b", "c", "a"])
})

test("文件从不存在变为已创建，之前两次读失败不应挡住新读取", async t => {
  const session = openRun(setup(t), { task: "create", writable: ["new.txt"] })
  t.after(() => session.close())
  const create: Call = {
    id: "write", type: "function",
    function: { name: "write_file", arguments: JSON.stringify({ name: "new.txt", text: "new" }) },
  }
  const requests: Reply[] = [reads("new", "new"), { role: "assistant", content: null, tool_calls: [create] }, reads("new")]
  const trace = await Array.fromAsync(run(session, async () => requests.shift() ?? done))
  assert.deepEqual(trace.filter(m => m.role === "tool").map(m => m.content),
    ["Error: ENOENT", "Error: ENOENT", "Created new.txt", "new"])
})

test("最近三轮已有的读取不重复带回，完整历史仍参与预算和停滞判断", async t => {
  const session = openRun(setup(t), { task: "read", maxCalls: 6 })
  t.after(() => session.close())
  const replies = [reads("a"), reads("b"), reads("a", "b"), reads("a"), reads("b", "c")]
  const views: (readonly Message[])[] = []
  await assert.rejects(Array.fromAsync(run(session, async messages => {
    views.push(messages)
    return replies.shift()!
  })), /Tool budget/)
  assert.equal(views.length, 5)
  assert.deepEqual(views[4].map(m => m.role), [
    "user", "assistant", "tool", "assistant", "tool", "tool", "assistant", "tool",
  ])
  assert.match(views[4].at(-1)!.content!, /^Error: NO_PROGRESS/)
  assert.equal(session.messages.filter(m => m.role === "tool").length, 5)
})

test("从旧的一批调用里提取短读取，不带回长文本、错误和无关内容", async t => {
  const dir = setup(t)
  writeFileSync(join(dir, "a.txt"), "甲".repeat(180)) // 180 个字，UTF-8 已有 540 字节。
  const session = openRun(dir, { task: "read" })
  t.after(() => session.close())
  const batch = { ...reads("a", "b", "missing"), content: "这段解释不必带回" }
  const turns = [batch, reads("c"), reads("d"), reads("e")]
  await Array.fromAsync(run(session, async view => {
    if (turns.length) return turns.shift()!
    assert.deepEqual(view.slice(1, 3), [
      { role: "assistant", content: null, tool_calls: [batch.tool_calls![1]] },
      { role: "tool", tool_call_id: "read-1", content: "b" },
    ])
    assert.deepEqual(view.slice(3), session.messages.slice(5))
    return done
  }))
  assert.equal(session.messages[2].content, "甲".repeat(180))
  assert.equal(session.messages[4].content, "Error: ENOENT")
})

test("每轮都叫 read-0，也只带回窗口外最新两组读取，不增加预算消耗", async t => {
  const dir = setup(t)
  for (const key of ["d", "e", "f"]) writeFileSync(join(dir, key + ".txt"), key)
  const session = openRun(dir, { task: "read", maxCalls: 6 })
  t.after(() => session.close())
  const names = ["a", "b", "c", "d", "e", "f"]
  await Array.fromAsync(run(session, async view => {
    if (names.length) return reads(names.shift()!)
    assert.deepEqual(view.filter(m => m.role === "tool").map(m => m.content), ["b", "c", "d", "e", "f"])
    return done
  }))
  assert.equal(session.messages.filter(m => m.role === "tool").length, 6)
})

test("同名文件随后读取失败，恢复时不会把过期的内容带回", async t => {
  const dir = setup(t)
  writeFileSync(join(dir, "d.txt"), "d")
  const session = openRun(dir, { task: "read" })
  const names = ["a", "a", "b", "c", "d"]
  for await (const message of run(session, async () => reads(names.shift()!))) {
    if (message.role !== "tool") continue
    if (names.length === 4) rmSync(join(dir, "a.txt"))
    if (!names.length) break
  }
  session.close()
  const resumed = openRun(dir)
  t.after(() => resumed.close())
  assert.equal(resumed.messages[4].content, "Error: ENOENT")
  await Array.fromAsync(run(resumed, async view => {
    assert.deepEqual(view.filter(m => m.role === "tool").map(m => m.content), ["b", "c", "d"])
    return done
  }))
})

test("--loop 拒绝多余的写和读，最后仍能从已有结果完成复制", t => {
  const cwd = setup(t)
  const log = execFileSync(process.execPath, [join(import.meta.dirname, "run.ts"), "--loop"], { cwd, encoding: "utf8" })
  const dir = log.match(/^Workspace: (.+)$/m)![1]
  assert.match(log, /DENIED/)
  assert.match(log, /REPEATED_READ/)
  assert.equal(existsSync(join(dir, "extra.txt")), false)
  assert.deepEqual(readFileSync(join(dir, "answer.txt")), readFileSync(join(dir, "note.txt")))
})
