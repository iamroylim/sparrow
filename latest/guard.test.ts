import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { run, type Call, type Message, type Reply } from "./agent.ts"
import { openRun } from "./session.ts"

function workspace(t: TestContext, options: { writable?: string[]; maxCalls?: number; askBeforeWrite?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sparrow-guard-"))
  let session = openRun(dir, { task: "测试工具权限和预算", ...options })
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

function call(id: string, name: string, tool = "write_file"): Call {
  return { id, type: "function", function: { name: tool, arguments: JSON.stringify({ name, text: id }) } }
}

function batch(...tool_calls: Call[]): Reply {
  return { role: "assistant", content: null, tool_calls }
}

function toolResult(message: Message | undefined, id: string, content: RegExp) {
  assert.ok(message?.role === "tool")
  assert.equal(message.tool_call_id, id)
  assert.match(message.content, content)
}

const finished: Reply = { role: "assistant", content: "完成" }

test("同一批里先拒绝越权请求，剩下两次写入分别审批，等待不消耗预算", async t => {
  const { dir, session, reopen } = workspace(t, {
    askBeforeWrite: true, writable: ["a.txt", "b.txt"], maxCalls: 3,
  })
  const reply = batch(call("x", "blocked.txt"), call("a", "a.txt"), call("b", "b.txt"))
  const first = await Array.fromAsync(run(session, async () => reply))
  toolResult(first[1], "x", /^Error: DENIED/)
  assert.equal(session.approvals.pending()?.position, 3)
  assert.throws(() => session.approvals.decide(4, "approve"), /No pending/)
  session.approvals.decide(3, "approve")
  assert.throws(() => session.approvals.decide(3, "reject"), /No pending/)

  const next = reopen()
  const second = await Array.fromAsync(run(next, async () => assert.fail("一批还没执行完")))
  assert.equal(second.length, 1)
  toolResult(second[0], "a", /^Created/)
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "a")
  assert.equal(next.approvals.pending()?.position, 4)
  assert.throws(() => next.approvals.decide(3, "approve"), /No pending/)
  next.approvals.decide(4, "reject")
  const end = await Array.fromAsync(run(reopen(), async messages => {
    toolResult(messages.at(-1), "b", /^Error: REJECTED/)
    return finished
  }))
  assert.deepEqual(end.at(-1), finished)
  assert.equal(existsSync(join(dir, "b.txt")), false)
  assert.equal(existsSync(join(dir, "blocked.txt")), false)
})

test("下一轮复用调用 ID 仍要重新审批，改变已批准的内容会停止执行", async t => {
  const { dir, session } = workspace(t, { askBeforeWrite: true, writable: ["a.txt", "b.txt"] })
  await Array.fromAsync(run(session, async () => batch(call("same", "a.txt"))))
  session.approvals.decide(2, "approve")
  const second = call("same", "b.txt")
  await Array.fromAsync(run(session, async () => batch(second)))
  assert.equal(session.approvals.pending()?.position, 4)
  session.approvals.decide(4, "approve")
  second.function.arguments = JSON.stringify({ name: "b.txt", text: "已替换" })
  await assert.rejects(Array.fromAsync(run(session, async () => finished)), /Write request changed/)
  assert.equal(existsSync(join(dir, "b.txt")), false)
})

test("审批前排除缺少正文和超过子进程输入上限的请求", async t => {
  const { session } = workspace(t, { askBeforeWrite: true, writable: ["a.txt"] })
  const missing = call("missing", "a.txt")
  missing.function.arguments = JSON.stringify({ name: "a.txt" })
  const large = call("large", "a.txt")
  large.function.arguments = JSON.stringify({ name: "a.txt", text: "a".repeat(65536) })
  const trace = await Array.fromAsync(run(session, async messages => messages.length === 1 ? batch(missing, large) : finished))
  assert.equal(session.approvals.pending(), undefined)
  toolResult(trace[1], "missing", /text must be a string/)
  toolResult(trace[2], "large", /input too large/)
})

test("默认拒绝写入，模型收到原调用 ID 的拒绝结果后还能继续", async t => {
  const { dir, session } = workspace(t)
  const reply = batch(call("拒写", "blocked.txt"))
  const trace = await Array.fromAsync(run(session, async messages => {
    if (messages.length === 1) return reply
    toolResult(messages.at(-1), "拒写", /^Error: DENIED/)
    return finished
  }))
  toolResult(trace[1], "拒写", /^Error: DENIED/)
  assert.deepEqual(trace.at(-1), finished)
  assert.equal(existsSync(join(dir, "blocked.txt")), false)
})

test("写入名单只允许指定文件，恢复后仍生效", async t => {
  const { dir, session, reopen } = workspace(t, { writable: ["before.txt", "after.txt"] })
  const reply = batch(call("前", "before.txt"), call("拒一", "blocked.txt"))
  for await (const message of run(session, async () => reply)) {
    if (message.role !== "tool" || message.tool_call_id !== "拒一") continue
    toolResult(message, "拒一", /^Error: DENIED/)
    break
  }
  assert.equal(readFileSync(join(dir, "before.txt"), "utf8"), "前")
  assert.equal(existsSync(join(dir, "blocked.txt")), false)

  const next = batch(call("后", "after.txt"), call("拒二", "blocked.txt"))
  const trace = await Array.fromAsync(run(reopen(), async messages => messages.length === 4 ? next : finished))
  toolResult(trace[2], "拒二", /^Error: DENIED/)
  assert.equal(readFileSync(join(dir, "after.txt"), "utf8"), "后")
  assert.equal(existsSync(join(dir, "blocked.txt")), false)
})

test("整批超出预算时抛错，连第一项也没有副作用", async t => {
  const { dir, session } = workspace(t, { writable: ["a.txt", "b.txt"], maxCalls: 1 })
  const reply = batch(call("a", "a.txt"), call("b", "b.txt"))
  const entries = readdirSync(dir)
  await assert.rejects(Array.fromAsync(run(session, async () => reply)), /Tool budget/)
  assert.deepEqual(readdirSync(dir), entries)
})

test("拒绝和失败各占一个预算名额，恢复后仍计入", async t => {
  const { dir, session, reopen } = workspace(t, { writable: ["a.txt", "b.txt"], maxCalls: 3 })
  const entries = readdirSync(dir)
  const reply = batch(call("拒写", "blocked.txt"), call("读失败", "missing.txt", "read_file"))
  for await (const message of run(session, async () => reply)) {
    if (message.role === "tool" && message.tool_call_id === "读失败") break
  }
  const next = batch(call("a", "a.txt"), call("b", "b.txt"))
  await assert.rejects(Array.fromAsync(run(reopen(), async messages => {
    toolResult(messages.at(-2), "拒写", /^Error: DENIED/)
    toolResult(messages.at(-1), "读失败", /^Error: ENOENT/)
    return next
  })), /Tool budget/)
  assert.deepEqual(readdirSync(dir), entries)
})

test("一轮中途暂停，恢复时已回填和待执行的调用刚好用完预算", async t => {
  const { dir, session, reopen } = workspace(t, { writable: ["a.txt", "b.txt"], maxCalls: 2 })
  const reply = batch(call("a", "a.txt"), call("b", "b.txt"))
  for await (const message of run(session, async () => reply)) {
    if (message.role === "tool") break
  }
  const first = join(dir, "a.txt")
  assert.equal(readFileSync(first, "utf8"), "a")
  assert.equal(existsSync(join(dir, "b.txt")), false)
  rmSync(first)

  const trace = await Array.fromAsync(run(reopen(), async () => finished))
  assert.deepEqual(trace, [{ role: "tool", tool_call_id: "b", content: "Created b.txt" }, finished])
  assert.equal(existsSync(first), false)
  assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "b")
})
