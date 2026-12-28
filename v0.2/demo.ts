import type { Model, Reply } from "./agent.ts"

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
  return { role: "assistant", content: "It works!" }
}
