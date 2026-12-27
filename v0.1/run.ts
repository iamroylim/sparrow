import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "./agent.ts"
import { demoModel } from "./demo.ts"
import { chatModel } from "./model.ts"

async function main() {
  const [mode, ...args] = process.argv.slice(2)
  if (mode && mode !== "--live") throw new Error('Usage: node run.ts [--live "task"]')

  let model = demoModel
  if (mode === "--live") {
    const { SPARROW_BASE_URL, SPARROW_MODEL, SPARROW_API_KEY } = process.env
    if (!SPARROW_BASE_URL || !SPARROW_MODEL) throw new Error("Set SPARROW_BASE_URL and SPARROW_MODEL")
    model = chatModel(SPARROW_BASE_URL, SPARROW_MODEL, SPARROW_API_KEY)
  }

  const workspace = mkdtempSync(join(tmpdir(), "sparrow-"))
  const code = randomUUID().slice(0, 8)
  writeFileSync(join(workspace, "note.txt"), code)
  const customTask = args.join(" ").trim()
  const task = customTask || "先读取 note.txt 文件，等待工具返回结果。得到结果之后，请新建文件 answer.txt，把刚才读到的内容原样写入。"

  console.log(`Sparrow · ${mode ? "live" : "offline demo"}\nWorkspace: ${workspace}\nTask: ${task}`)
  for await (const message of run(task, model, workspace)) {
    if (message.role === "tool") console.log("  ←", message.content)
    else if (message.tool_calls?.length) {
      for (const { function: fn } of message.tool_calls) console.log("  →", fn.name, fn.arguments)
    } else console.log("Agent:", message.content)
  }

  // 验收看磁盘上的结果，不能只听模型说它完成了。
  if (!customTask) {
    const answer = join(workspace, "answer.txt")
    if (!existsSync(answer) || readFileSync(answer, "utf8") !== code) {
      throw new Error("Copy failed: answer.txt is missing or differs from note.txt")
    }
    console.log("✓ note.txt = answer.txt")
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
