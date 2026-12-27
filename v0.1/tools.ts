import { constants, closeSync, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Call } from "./agent.ts"

function tool(name: string, description: string, keys: string[]) {
  return {
    type: "function",
    function: {
      name, description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(keys.map(key => [key, { type: "string" }])),
        required: keys,
        additionalProperties: false,
      },
    },
  }
}

export const tools = [
  tool("read_file", "Read a .txt file by name, without directories.", ["name"]),
  tool("write_file", "Create a new .txt file by name. Never overwrite.", ["name", "text"]),
]

export function execute(workspace: string, call: Call): string {
  try {
    const { name, text } = JSON.parse(call.function.arguments)
    if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+\.txt$/.test(name)) {
      return "Error: use a simple .txt filename"
    }
    const path = join(workspace, name)

    switch (call.function.name) {
      case "read_file": {
        // 不跟随指向工作目录之外的符号链接。
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          if (!fstatSync(fd).isFile()) return "Error: expected a regular file"
          return readFileSync(fd, "utf8")
        } finally {
          closeSync(fd)
        }
      }
      case "write_file":
        if (typeof text !== "string") return "Error: text must be a string"
        writeFileSync(path, text, { flag: "wx" })
        return `Created ${name}`
      default:
        return "Error: unknown tool"
    }
  } catch (error) {
    // 只把错误类型交给模型，避免泄露宿主机绝对路径。
    if (error instanceof SyntaxError || error instanceof TypeError) return "Error: invalid arguments"
    return `Error: ${(error as NodeJS.ErrnoException).code ?? "tool failed"}`
  }
}
