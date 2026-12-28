import type { Model, Reply } from "./agent.ts"
import { tools } from "./tools.ts"

type Completion = { choices?: { message?: Reply; finish_reason?: string }[] }

export function chatModel(baseURL: string, model: string, apiKey?: string): Model {
  return async messages => {
    const response = await fetch(`${baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
      },
      body: JSON.stringify({ model, messages, tools }),
      signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error(`Model returned HTTP ${response.status}`)

    const data = await response.json() as Completion
    const choice = data?.choices?.[0]
    if (choice?.finish_reason && !["stop", "tool_calls"].includes(choice.finish_reason)) {
      throw new Error(`Incomplete response: ${choice.finish_reason}`)
    }

    const reply = choice?.message
    if (reply?.role !== "assistant") throw new Error("Missing assistant response")
    const calls = reply.tool_calls ?? []
    if (!Array.isArray(calls)) throw new Error("Invalid tool calls")
    if (!calls.length && (typeof reply.content !== "string" || !reply.content.trim())) {
      throw new Error("Missing final text")
    }

    // 先检查整批调用，避免执行了写入才发现后面的结果无法配对。
    const ids = new Set<string>()
    for (const call of calls) {
      if (call?.type !== "function" || typeof call.id !== "string" || !call.id.trim() ||
          ids.has(call.id) || typeof call.function?.name !== "string" ||
          !call.function.name.trim() || typeof call.function.arguments !== "string") {
        throw new Error("Invalid tool call")
      }
      ids.add(call.id)
    }
    return reply
  }
}
