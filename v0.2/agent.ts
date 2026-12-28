import { execute } from "./tools.ts"
import type { Session } from "./session.ts"

export type Call = {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

export type Reply = { role: "assistant"; content: string | null; tool_calls?: Call[] }
export type Message =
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
  const { dir, messages, settings } = session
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
      for (const call of last.tool_calls.slice(completed)) {
        const result: Message = {
          role: "tool",
          tool_call_id: call.id,
          content: execute(dir, call, messages.length),
        }
        // 先保存结果再通知外层。即使外层收到消息就暂停，恢复时也能跳过这个工具。
        session.append(result)
        yield result
      }
    }

    const reply = await model(messages)
    turns++
    // 请求工具的消息也要先保存。若在 yield 处退出，下次能找回模型要求的工具和参数。
    session.append(reply)
    yield reply
  }
}
