import { execute } from "./tools.ts"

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

export async function* run(task: string, model: Model, workspace: string, maxTurns = 8) {
  const messages: Message[] = [{ role: "user", content: task }]

  for (let turn = 1; turn <= maxTurns; turn++) {
    const reply = await model(messages)
    messages.push(reply)
    yield reply

    if (!reply.tool_calls?.length) return
    if (turn === maxTurns) throw new Error("Turn limit reached before executing more tools")

    // 一轮可能有多个调用。全部结果配对后才能把历史交回模型。
    for (const call of reply.tool_calls) {
      const result: Message = {
        role: "tool",
        tool_call_id: call.id,
        content: execute(workspace, call),
      }
      messages.push(result)
      yield result
    }
  }
}
