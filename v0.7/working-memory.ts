import type { Message } from "./agent.ts"
import { filename } from "./guard.ts"

// 只从当前任务的历史提取。恢复时可重算，无需再维护一份可能与 SQLite 不同步的记录。
export function workingMemory(messages: readonly Message[], start: number): Message[] {
  if (start <= 1) return [] // 还没有滑出三轮窗口的消息
  const reads = new Map<string, Message[]>()

  for (const [i, reply] of messages.entries()) {
    if (reply.role !== "assistant" || !reply.tool_calls) continue
    for (const [offset, call] of reply.tool_calls.entries()) {
      if (call.function.name !== "read_file") continue
      // 例如 [模型要求读 A 和 B, A 的结果, B 的结果]。B 在本轮排第二，结果在 i + 2。
      const result = messages[i + 1 + offset]
      if (result?.role !== "tool" || result.tool_call_id !== call.id) continue
      const name = filename(call)
      if (!name) continue

      // 先删旧值，再决定要不要补回。比如第二次读 A 时文件已不存在，不能再拿第一次的内容。
      reads.delete(name)
      if (i >= start || result.content.startsWith("Error:")) continue

      // 只保留这一次读取和原结果。文件内容仍是 tool 消息，不能变成系统指令。
      const pair: Message[] = [{ role: "assistant", content: null, tool_calls: [call] }, result]
      // 太长就跳过，避免把截断的文件当成完整内容。字节数包含请求参数和结果。
      if (Buffer.byteLength(JSON.stringify(pair)) <= 512) reads.set(name, pair)
    }
  }

  // Map 先删再插会把最新读取排到末尾。最多带回两组，每组的请求和结果一起出现。
  return [...reads.values()].slice(-2).flat()
}
