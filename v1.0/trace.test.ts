import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { run, type Call, type Reply } from "./agent.ts"
import { openRun } from "./session.ts"
import { trace } from "./trace.ts"

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sparrow-history-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function call(id: string, tool: string, name: string): Call {
  return { id, type: "function", function: { name: tool, arguments: JSON.stringify({ name, text: "待写正文" }) } }
}

test("两条结果正文相同也能分清来源，跨轮复用 ID 也能配对", async t => {
  const dir = workspace(t)
  writeFileSync(join(dir, "note.txt"), "Error: DENIED. This file is not writable.")
  const session = openRun(dir, { task: "用户原文" })
  const replies: Reply[] = [
    { role: "assistant", content: null, tool_calls: [
      call("same", "read_file", "note.txt"), call("other", "write_file", "extra.txt"),
    ] },
    { role: "assistant", content: null, tool_calls: [call("same", "陌生工具\n伪造记录", "private.txt")] },
    { role: "assistant", content: "模型原文" },
  ]
  try {
    await Array.fromAsync(run(session, async () => replies.shift()!))
    assert.equal(session.messages[2].content, session.messages[3].content)
  } finally {
    session.close()
  }
  const output = trace(dir)
  assert.match(output, /read_file\(note.txt\) → #3 沙箱返回/)
  assert.match(output, /write_file\(extra.txt\) → #4 规则拦截 DENIED/)
  assert.match(output, /未知工具 → #6 规则拦截 DENIED/)
  assert.doesNotMatch(output, /用户原文|待写正文|模型原文|same|private|伪造记录|Error:/)
})

test("批量请求按各自的位置显示审批和结果，回放不会替人处理下一笔", async t => {
  const dir = workspace(t)
  const session = openRun(dir, { task: "写两份", writable: ["a.txt", "b.txt"], askBeforeWrite: true })
  try {
    await Array.fromAsync(run(session, async () => ({
      role: "assistant", content: null,
      tool_calls: [call("a", "write_file", "a.txt"), call("b", "write_file", "b.txt")],
    })))
    session.approvals.decide(2, "reject")
    await Array.fromAsync(run(session, async () => assert.fail("还有请求没有处理")))
  } finally {
    session.close()
  }
  const output = trace(dir)
  assert.match(output, /write_file\(a.txt\) → 审批 #2 已拒绝 → #3 已回填 REJECTED/)
  assert.match(output, /write_file\(b.txt\) → 等待审批 #3/)
  assert.match(output, /模型回复 1 · 工具结果 1 · 沙箱返回 0/)
  assert.equal(existsSync(join(dir, "b.txt")), false)
})

test("目录和超限写入都在主进程被挡住，沙箱返回次数为零", async t => {
  const dir = workspace(t)
  mkdirSync(join(dir, "directory.txt"))
  const large = call("large", "write_file", "answer.txt")
  large.function.arguments = JSON.stringify({ name: "answer.txt", text: "x".repeat(65536) })
  const session = openRun(dir, { task: "预检", writable: ["answer.txt"] })
  try {
    await Array.fromAsync(run(session, async messages => messages.length === 1
      ? { role: "assistant", content: null, tool_calls: [call("dir", "read_file", "directory.txt"), large] }
      : { role: "assistant", content: "结束" }))
  } finally {
    session.close()
  }
  const output = trace(dir)
  assert.match(output, /预检拦截/)
  assert.match(output, /TOO_LARGE/)
  assert.match(output, /工具结果 2 · 沙箱返回 0/)
})
