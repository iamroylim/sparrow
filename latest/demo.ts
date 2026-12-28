import type { Model, Reply } from "./agent.ts"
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
