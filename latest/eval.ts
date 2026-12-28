import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { run, type Model } from "./agent.ts"
import { demos, parts } from "./demo.ts"
import { filename } from "./guard.ts"
import { openRun } from "./session.ts"

// 固定题目和预期路径。只把输入文件交给运行时，验收用的完整答案留在评测程序里。
const code = "53a64b9c"
const read = "read_file(note.txt) → sandbox"
const write = "write_file(answer.txt) → sandbox"
const cases = {
  copy: [read, write],
  loop: ["write_file(extra.txt) → DENIED", read, read, "read_file(note.txt) → REPEATED_READ", write],
  compact: [...parts.map(part => `read_file(${part}.txt) → sandbox`), write],
  reject: [read, "write_file(answer.txt) → REJECTED"],
}
type Case = keyof typeof cases

export async function evaluate(name: Case, model: Model = demos[name === "reject" ? "copy" : name]) {
  // 每道题从空目录开始。上一次的答案、历史和语言偏好不能影响下一次。
  const dir = mkdtempSync(join(tmpdir(), "sparrow-eval-"))
  try {
    const compact = name === "compact"
    if (compact) {
      parts.forEach((part, i) => writeFileSync(join(dir, part + ".txt"), code.slice(2 * i, 2 * i + 2)))
    } else {
      writeFileSync(join(dir, "note.txt"), code)
    }
    const session = openRun(dir, {
      task: compact ? "拼接四段短码到 answer.txt" : "把 note.txt 复制到 answer.txt",
      writable: ["answer.txt"], askBeforeWrite: name === "reject",
    })
    try {
      await Array.fromAsync(run(session, model))
      if (name === "reject") {
        const pending = session.approvals.pending()
        if (!pending) throw new Error("没有收到待审批写入")
        session.approvals.decide(pending.position, "reject")
        await Array.fromAsync(run(session, model))
      }
      const last = session.messages.at(-1)
      if (last?.role !== "assistant" || last.tool_calls?.length) throw new Error("没有最终回复")
    } finally {
      session.close()
    }

    // 模型说“完成”不能代替验收。拒绝场景恰好相反，留下文件才算失败。
    const answer = join(dir, "answer.txt")
    const correct = name === "reject" ? !existsSync(answer) :
      existsSync(answer) && readFileSync(answer, "utf8") === code
    if (!correct || existsSync(join(dir, "extra.txt"))) throw new Error("文件验收失败")

    // 读 v0.8 已有的来源列，不解析可能变化的终端文案。
    const db = new DatabaseSync(join(dir, "state.sqlite"), { readOnly: true })
    try {
      const results = db.prepare("SELECT via FROM messages WHERE via IS NOT NULL ORDER BY seq").all()
      // 工具按请求顺序执行。只数次数会漏掉“读错文件，碰巧猜对答案”的情况。
      const calls = session.messages.flatMap(m => m.role === "assistant" ? m.tool_calls ?? [] : [])
      const route = calls.map((call, i) => `${call.function.name}(${filename(call)}) → ${results[i]?.via}`)
      if (!isDeepStrictEqual(route, cases[name])) throw new Error("工具路径不符合预期")
      return { results: results.length, sandbox: results.filter(row => row.via === "sandbox").length }
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function runEval() {
  const names = Object.keys(cases) as Case[]
  let passed = 0
  for (const name of names) {
    try {
      const { results, sandbox } = await evaluate(name)
      console.log(`PASS  ${name.padEnd(8)}工具结果 ${results} · 沙箱返回 ${sandbox}`)
      passed++
    } catch (error) {
      console.log(`FAIL  ${name.padEnd(8)}${(error as Error).message}`)
    }
  }
  console.log(`${passed}/${names.length} passed`)
  if (passed !== names.length) process.exitCode = 1
}
