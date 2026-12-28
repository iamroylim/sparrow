import {
  constants, closeSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, rmSync, writeFileSync,
} from "node:fs"
import { join } from "node:path"
import type { Call } from "./agent.ts"

export const maxBytes = 64 * 1024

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

export function validName(name: unknown): name is string {
  return typeof name === "string" && /^[a-zA-Z0-9_-]+\.txt$/.test(name)
}

// 进程可能刚创建 answer.txt 就退出，来不及把成功结果写进 SQLite。
// 为了认出这次写入，保留两个指向同一文件的名字，例如 .write-4 和 answer.txt。
function createFile(path: string, receipt: string, text: string) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (file) {
    // 用户原来的文件也可能恰好内容相同。先比设备号 dev 和文件编号 ino，
    // 确认两个名字指向同一个文件，再检查内容是否仍与写入时一致。
    const source = lstatSync(receipt, { bigint: true, throwIfNoEntry: false })
    if (!file.isFile() || source?.dev !== file.dev || source.ino !== file.ino) return false
    return readFileSync(path).equals(Buffer.from(text, "utf8"))
  }

  // 上次可能在写完凭证前崩溃。重新创建，绝不截断已经链接出去的文件。
  rmSync(receipt, { force: true })
  writeFileSync(receipt, text, { flag: "wx" })
  // linkSync 创建硬链接，给写好的文件增加目标名，不复制内容，也不会覆盖已有目标。
  linkSync(receipt, path)
  return true
}

export function execute(workspace: string, call: Call, position: number): string {
  try {
    const { name, text } = JSON.parse(call.function.arguments)
    if (!validName(name)) return "Error: use a simple .txt filename"
    const path = join(workspace, name)

    switch (call.function.name) {
      case "read_file": {
        // 不跟随指向工作目录之外的符号链接。
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const file = fstatSync(fd)
          if (!file.isFile()) return "Error: expected a regular file"
          // 超过管道预算就整次拒绝，不能把截断的内容当作完整文件。
          if (file.size > maxBytes) return "Error: tool output too large"
          // 无效的 UTF-8 字节会变成替换字符「�」，传回去时可能比原文件更大。
          const text = readFileSync(fd, "utf8")
          return Buffer.byteLength(text) > maxBytes ? "Error: tool output too large" : text
        } finally {
          closeSync(fd)
        }
      }
      case "write_file":
        if (typeof text !== "string") return "Error: text must be a string"
        // position 是执行前的消息数。结果还没入库时，重启后仍能算出同一个凭证名。
        if (!createFile(path, join(workspace, `.write-${position}`), text)) return "Error: EEXIST"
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
