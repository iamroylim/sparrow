import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { run } from "./agent.ts"
import { demos, parts } from "./demo.ts"
import { runEval } from "./eval.ts"
import { languagePreference } from "./memory.ts"
import { chatModel } from "./model.ts"
import { sandbox } from "./sandbox.ts"
import { openRun } from "./session.ts"
import { trace } from "./trace.ts"

const copyTask = "先读取 note.txt 文件，等待工具返回结果。得到结果之后，请新建文件 answer.txt，把刚才读到的内容原样写入。"
const compactTask = "按顺序读取 part1.txt 到 part4.txt，每轮只读一段。把四段原样拼接，写入 answer.txt。"

function liveModel() {
  const { SPARROW_BASE_URL, SPARROW_MODEL, SPARROW_API_KEY } = process.env
  if (!SPARROW_BASE_URL || !SPARROW_MODEL) throw new Error("Set SPARROW_BASE_URL and SPARROW_MODEL")
  // 把服务地址和模型名算成一个用于比较的字符串。恢复时重新计算，防止把历史发给别的服务。
  // 密钥不参与计算，也不存进数据库，所以换密钥不影响恢复。
  const key = createHash("sha256").update(JSON.stringify([SPARROW_BASE_URL, SPARROW_MODEL])).digest("hex")
  return { key, model: chatModel(SPARROW_BASE_URL, SPARROW_MODEL, SPARROW_API_KEY) }
}

// 用两个真实存在的文件单独验证第二层限制。故意让第二次调用请求授权范围外的文件。
function sandboxDemo() {
  const dir = mkdtempSync(join(tmpdir(), "sparrow-sandbox-"))
  try {
    writeFileSync(join(dir, "note.txt"), "hello")
    writeFileSync(join(dir, "other.txt"), "private")
    const grant = { name: "note.txt", write: false }
    for (const name of ["note.txt", "other.txt"]) {
      const { content: result } = sandbox(dir, {
        id: "read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ name }) },
      }, 2, grant)
      if (result !== (name === grant.name ? "hello" : "Error: ERR_ACCESS_DENIED")) {
        throw new Error("Sandbox check failed")
      }
      console.log(`read_file(${name}) → ${result}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 审批时让模型文本保持在一行。显式展示换行和文字方向控制符，避免它们改变预览。
function oneLine(value: unknown) {
  return JSON.stringify(value).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"))
}

async function main() {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === "--eval" && !args.length) return runEval()
  if (mode === "--sandbox" && !args.length) return sandboxDemo()
  const root = join(process.cwd(), ".sparrow", "v1.0")
  // 回放在加载模型、读取偏好和创建任务之前就返回。即使原任务用的是真实模型也能离线查看。
  if (mode === "--trace") {
    if (args.length !== 1 || !/^[a-f0-9]{16}$/.test(args[0])) throw new Error("Usage: node run.ts --trace <runId>")
    console.log(trace(join(root, args[0])))
    return
  }
  // 只有用户在命令行明确要求时才能改偏好。管理偏好本身不创建任务，也不调用模型。
  if (mode === "--remember") {
    const [language] = args
    if (args.length !== 1 || (language !== "zh" && language !== "en")) {
      throw new Error("Usage: node run.ts --remember zh|en")
    }
    console.log("Language:", languagePreference(root, language))
    return
  }
  if (!args.length && (mode === "--memory" || mode === "--forget")) {
    const language = mode === "--forget" ? languagePreference(root, "forget") : languagePreference(root)
    console.log("Language:", language ?? "unset")
    return
  }
  const decision = mode === "--approve" ? "approve" : mode === "--reject" ? "reject" : undefined
  const resume = mode === "--resume" || !!decision
  // 组合四段拼接与逐笔审批。恢复只读这两个已有设置，无需另写一套执行循环。
  const tour = mode === "--tour"
  const ask = mode === "--ask" || tour
  const compact = mode === "--compact" || tour
  const valid = !mode || mode === "--live" || ((mode === "--pause" || mode === "--loop") && !args.length) ||
    (tour && !args.length) ||
    (mode === "--ask" && (!args.length || (args.length === 1 && args[0] === "--live"))) ||
    (mode === "--compact" && (!args.length || (args.length === 1 && args[0] === "--pause"))) ||
    (resume && /^[a-f0-9]{16}$/.test(args[0]) &&
      (decision ? args.length === 2 && /^[1-9]\d*$/.test(args[1]) : args.length === 1))
  if (!valid) throw new Error('Usage: node run.ts [--tour | --eval | --trace <runId> | --ask [--live] | --approve <runId> <position> | --reject <runId> <position> | --sandbox | --pause | --compact [--pause] | --loop | --live "task" | --resume <runId> | --remember zh|en | --memory | --forget]')

  const id = resume ? args[0] : randomBytes(8).toString("hex")
  const dir = join(root, id)
  const live = mode === "--live" || (ask && args[0] === "--live") ? liveModel() : undefined
  const task = mode === "--live" ? args.join(" ").trim() : ""
  // 只在新任务开始前读一次。偏好读取失败时，不会留下半个任务目录。
  const language = resume ? undefined : languagePreference(root)
  const code = randomBytes(4).toString("hex")
  if (!resume) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (compact) {
      for (const [i, part] of parts.entries()) {
        writeFileSync(join(dir, part + ".txt"), code.slice(2 * i, 2 * i + 2), { flag: "wx" })
      }
    } else {
      writeFileSync(join(dir, "note.txt"), code, { flag: "wx" })
    }
  }

  // 新任务把当前偏好和原始短码一起存进自己的配置。恢复时只给目录，沿用当时的配置。
  const session = openRun(dir, resume ? undefined : {
    task: task || (compact ? compactTask : copyTask), modelKey: live?.key, expected: task ? undefined : code,
    language, askBeforeWrite: ask,
    demo: compact ? "compact" : mode === "--loop" ? "loop" : "copy",
    // 默认任务只需要新建 answer.txt。自定义任务默认只读。
    writable: task ? [] : ["answer.txt"],
  })
  try {
    const { settings, messages } = session
    const show = (text: string | null) => settings.askBeforeWrite && settings.modelKey ? oneLine(text) : text
    console.log(`Run: ${id}\nWorkspace: ${dir}\nTask: ${messages[0].content}`)
    const entry = relative(process.cwd(), process.argv[1])
    const script = /^[\w./][\w./-]*$/.test(entry) ? entry : `-- '${entry.replaceAll("'", "'\\''")}'`
    console.log(`Resume: node ${script} --resume ${id}`)
    console.log(`Trace: node ${script} --trace ${id}`)
    const teaching = settings.demo === "compact" && settings.askBeforeWrite
    if (tour) console.log("每轮读一段。读完第四段，第一段就会滑出最近三轮。")

    // 如果已有最终回复，直接显示它。下方仍会检查文件，防止把模型说的「成功」当成验收结果。
    const last = messages.at(-1)!
    if (!decision && last.role === "assistant" && !last.tool_calls?.length) {
      console.log("Agent (saved):", show(last.content))
    } else {
      const target = settings.modelKey ? live ?? liveModel() : undefined
      if (target?.key !== settings.modelKey) throw new Error("Model or endpoint changed")
      // 服务配置错误时保留待审批状态，不能让失败的命令留下一个生效的批准。
      if (decision) session.approvals.decide(Number(args[1]), decision)
      const model = target?.model ?? demos[settings.demo ?? "copy"]
      for await (const message of run(session, model)) {
        if (message.role === "tool") {
          console.log("  ←", show(message.content))
          // 收到工具结果时它已经入库。这里退出会关闭连接，下一次启动从保存的位置继续。
          if (mode === "--pause" || (compact && args[0] === "--pause" && message.tool_call_id === parts.at(-1))) {
            console.log(compact ? "Paused after reading all four parts." : "Paused after the first tool result.")
            return
          }
        } else if (message.tool_calls?.length) {
          for (const { function: fn } of message.tool_calls) {
            if (settings.askBeforeWrite && !teaching) console.log("  →", show(fn.name))
            else console.log("  →", fn.name, fn.arguments)
          }
        } else console.log("Agent:", show(message.content))
      }
    }

    const pending = session.approvals.pending()
    if (pending) {
      if (teaching) console.log("工作记忆补回了第一段。先用 Trace 查看记录，再选 Approve 或 Reject。")
      // 用与工具相同的 JSON 解析结果展示内容，换行等控制字符保持转义。
      const { name, text } = JSON.parse(pending.call.function.arguments)
      console.log(`Pending write #${pending.position}: ${oneLine({ name, text })}`)
      console.log(`Approve: node ${script} --approve ${id} ${pending.position}`)
      console.log(`Reject: node ${script} --reject ${id} ${pending.position}`)
      return
    }

    if (settings.expected) {
      const answer = join(dir, "answer.txt")
      if (settings.askBeforeWrite && !existsSync(answer) && session.approvals.allRejected()) {
        console.log("Write rejected. No answer.txt created.")
        return
      }
      if (!existsSync(answer) || readFileSync(answer, "utf8") !== settings.expected) {
        throw new Error("Copy failed: answer.txt is missing or differs from the original code")
      }
      console.log(settings.demo === "compact" ? "✓ All four parts match answer.txt" : "✓ note.txt = answer.txt")
    }
  } finally {
    session.close()
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
