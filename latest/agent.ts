import { checkBudget, guardedCall } from "./guard.ts"
import { languageHints, type Language } from "./memory.ts"
import type { Session } from "./session.ts"
import { workingMemory } from "./working-memory.ts"

export type Call = {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

// 文件里也可能写着「Error: DENIED」。在产生结果时记下来源，回放时就不用猜正文。
export type ToolOutcome = {
  via: "sandbox" | "precheck" | "DENIED" | "REPEATED_READ" | "NO_PROGRESS" | "REJECTED" | "INVALID" | "TOO_LARGE"
  content: string
}

export type Reply = { role: "assistant"; content: string | null; tool_calls?: Call[] }
export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | Reply
  | { role: "tool"; tool_call_id: string; content: string }

export type Model = (messages: readonly Message[]) => Promise<Reply>

export async function* run(session: Session, model: Model) {
  // SQLite 的锁挡得住另一个连接。同一进程若调用两次 run(session, ...)，
  // 两个循环共用一个连接，还得靠 running 避免它们同时接手同一批工具。
  if (session.running) throw new Error("Session already running")
  session.running = true
  try {
    // yield* 把内部循环产出的消息逐条交给调用方。调用方提前 break 也会进入 finally。
    yield* loop(session, model)
  } finally {
    session.running = false
  }
}

async function* loop(session: Session, model: Model) {
  const { messages, settings } = session
  // 一次模型回复可能要求调用多个工具，但只算一轮。从历史计数，重启后不会多出 8 轮。
  let turns = messages.filter(m => m.role === "assistant").length
  const maxTurns = settings.maxTurns ?? 8
  if (maxTurns < 1) throw new Error("Turn limit reached before requesting the model")

  while (true) {
    // 只数最后一轮已保存的结果。不同轮次可以复用同一个 tool_call_id。
    const index = messages.findLastIndex(m => m.role === "assistant")
    const last = messages[index]
    if (last?.role === "assistant") {
      // 最后一次回复没有要求用工具，说明模型已经给出最终答案。恢复时也无需再问一次。
      if (!last.tool_calls?.length) return
      if (turns >= maxTurns) throw new Error("Turn limit reached before executing more tools")

      // 例如 [用户, 模型要求 A 和 B, A 的结果]，共 3 条，模型回复的下标是 1。
      // 工具按顺序执行并保存，所以 3 - 1 - 1 = 1 个结果，slice(1) 只剩 B。
      const completed = messages.length - index - 1
      const pending = last.tool_calls.slice(completed)
      checkBudget(session, pending.length)
      for (const call of pending) {
        const outcome = guardedCall(session, call)
        // 等待审批时还没有工具结果。若在这里追加一条“等待中”，恢复时就会把它跳过。
        if (outcome === undefined) return
        const result: Message = {
          role: "tool",
          tool_call_id: call.id,
          // 拒绝也算一个结果，沿用原 ID 回填，下一轮模型才有机会换路。
          content: outcome.content,
        }
        // 来源只给本地回放看。模型仍然收到原来的 tool 消息。
        session.append(result, outcome.via)
        yield result
      }
    }

    const reply = await model(context(messages, settings.language))
    turns++
    // 请求工具的消息也要先保存。若在 yield 处退出，下次能找回模型要求的工具和参数。
    session.append(reply)
    yield reply
  }
}

// 按 assistant 切分最近三轮，避免单独留下没有请求的工具结果。
// SQLite 里仍保留完整历史，权限检查、预算和恢复都使用原数组。
function context(messages: Message[], language?: Language) {
  const rounds = messages.flatMap((m, i) => m.role === "assistant" ? [i] : [])
  // 假设四轮从下标 [1, 3, 6, 8] 开始，at(-3) 取到 3。保留下标 0 的任务，再从 3 取到末尾。
  const start = rounds.at(-3) ?? 1
  // 例：读完第 4 段后，窗口里有 2、3、4，工作记忆把第 1 段补在它们前面。
  const earlier = workingMemory(messages, start)
  const view = [messages[0], ...earlier, ...messages.slice(start)]
  // 只改即将发给模型的副本。这样每轮都有偏好，原始历史也不会越积越多条系统消息。
  if (language) view.unshift({ role: "system", content: languageHints[language] })
  return view
}
