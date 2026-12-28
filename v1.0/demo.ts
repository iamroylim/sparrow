import type { Model, Reply } from "./agent.ts"
import { rejectedWrite } from "./guard.ts"
import { languageHints } from "./memory.ts"

function request(id: string, name: string, args: object): Reply {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  }
}

// 只模拟模型的选择。文件读写和工具结果都走真实的 Agent Loop。
export const demoModel: Model = async messages => {
  const last = messages.at(-1)!
  if (last.role === "user") return request("read", "read_file", { name: "note.txt" })
  if (last.role === "tool" && last.tool_call_id === "write" && last.content === rejectedWrite) {
    return { role: "assistant", content: "已拒绝写入，未复制文件。" }
  }
  if (last.role !== "tool" || last.content.startsWith("Error:")) throw new Error("Demo tool failed")
  if (last.tool_call_id === "read") {
    return request("write", "write_file", { name: "answer.txt", text: last.content })
  }
  // 和真实模型一样，离线演示只能从收到的消息里获知偏好。
  const hint = messages[0].role === "system" ? messages[0].content : undefined
  if (hint === languageHints.zh) return { role: "assistant", content: "复制完成！" }
  if (hint === languageHints.en) return { role: "assistant", content: "Copy complete!" }
  return { role: "assistant", content: "It works!" }
}

// 故意请求一次越权写入。读三次同一份文件后，只有收到运行时的劝退信息才换路。
export const loopModel: Model = async messages => {
  const last = messages.at(-1)!
  if (last.role === "user") return request("extra", "write_file", { name: "extra.txt", text: "extra" })
  if (last.role !== "tool") throw new Error("Expected tool result")

  switch (last.tool_call_id) {
    case "extra": return request("read-1", "read_file", { name: "note.txt" })
    case "read-1": return request("read-2", "read_file", { name: "note.txt" })
    case "read-2": return request("read-3", "read_file", { name: "note.txt" })
    case "read-3": {
      if (!last.content.startsWith("Error: REPEATED_READ")) throw new Error("Expected read guard")
      const previous = messages.find(m => m.role === "tool" && m.tool_call_id === "read-2")
      return request("write", "write_file", { name: "answer.txt", text: previous?.content })
    }
    default: return demoModel(messages)
  }
}

export const parts = ["part1", "part2", "part3", "part4"]

// 一轮只读一段。故意让第 1 段滑出最近三轮，检验第 5 轮能否拼出完整短码。
const compactModel: Model = async messages => {
  const last = messages.at(-1)!
  if (last.role === "tool" && last.tool_call_id === "write") return demoModel(messages)
  const next = last.role === "tool" ? parts.indexOf(last.tool_call_id) + 1 : 0
  const part = parts[next]
  if (part) return request(part, "read_file", { name: part + ".txt" })

  // 不访问磁盘或验收答案。少任何一段都明确失败，不能偷偷重读。
  const text = parts.map(id => {
    const result = messages.find(m => m.role === "tool" && m.tool_call_id === id)
    if (!result || !result.content || result.content.startsWith("Error:")) {
      throw new Error(`Missing ${id} in model context`)
    }
    return result.content
  }).join("")
  return request("write", "write_file", { name: "answer.txt", text })
}

export const demos = { copy: demoModel, loop: loopModel, compact: compactModel }
