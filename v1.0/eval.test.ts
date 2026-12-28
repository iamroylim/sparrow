import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { demoModel } from "./demo.ts"
import { evaluate } from "./eval.ts"

test("四道固定题离线运行，工作目录里不留下任务", t => {
  const cwd = mkdtempSync(join(tmpdir(), "sparrow-report-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const output = execFileSync(process.execPath, [join(import.meta.dirname, "run.ts"), "--eval"],
    { cwd, env: {}, encoding: "utf8" })
  assert.match(output, /copy +工具结果 2 · 沙箱返回 2/)
  assert.match(output, /loop +工具结果 5 · 沙箱返回 3/)
  assert.match(output, /compact +工具结果 5 · 沙箱返回 5/)
  assert.match(output, /reject +工具结果 2 · 沙箱返回 1/)
  assert.match(output, /4\/4 passed/)
  assert.deepEqual(readdirSync(cwd), [])
})

test("只回复成功却没写文件，不能通过验收", async () => {
  await assert.rejects(evaluate("copy", async () => ({ role: "assistant", content: "完成" })), /文件验收失败/)
})

test("先读错文件再硬猜正确答案，即使沙箱调用次数相同也应失败", async () => {
  await assert.rejects(evaluate("copy", async messages => {
    if (messages.length === 1) {
      const reply = await demoModel(messages)
      reply.tool_calls![0].function.arguments = '{"name":"missing.txt"}'
      return reply
    }
    if (messages.length === 3) {
      return demoModel([{ role: "tool", tool_call_id: "read", content: "53a64b9c" }])
    }
    return demoModel(messages)
  }), /工具路径不符合预期/)
})
