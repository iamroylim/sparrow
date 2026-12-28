import { spawnSync } from "node:child_process"
import { lstatSync, realpathSync } from "node:fs"
import { join } from "node:path"
import type { Call, ToolOutcome } from "./agent.ts"
import { maxBytes, validName } from "./tools.ts"

type Grant = { name: string; write: boolean }

// 审批前和执行前用同一个限制，连同请求外层的 JSON 一起计入字节数。
export function toolInput(call: Call, position: number) {
  const input = JSON.stringify({ call, position })
  if (Buffer.byteLength(input) <= maxBytes) return input
}

export function sandbox(dir: string, call: Call, position: number, grant: Grant): ToolOutcome {
  // 授权来自运行时。不能直接把模型传来的参数拼进 Node 的启动选项。
  if (!validName(grant.name) || !Number.isSafeInteger(position) || position < 0) {
    return { via: "precheck", content: "Error: invalid grant" }
  }
  const input = toolInput(call, position)
  if (!input) return { via: "TOO_LARGE", content: "Error: tool input too large" }
  const cwd = realpathSync(dir)
  const target = join(cwd, grant.name)
  // 写入要核对目标和凭证是否指向同一文件，所以两个文件都需要读写权限。
  const files = grant.write ? [target, join(cwd, `.write-${position}`)] : [target]
  const tools = join(import.meta.dirname, "tools.ts")
  if (cwd.includes("*") || tools.includes("*")) return { via: "precheck", content: "Error: unsupported sandbox path" }
  const flags = ["--permission", `--allow-fs-read=${tools}`]
  for (const path of files) {
    // 目录授权会包含子目录，符号链接也可能指到别处。只接受普通文件或新文件。
    try {
      const file = lstatSync(path, { throwIfNoEntry: false })
      if (file && !file.isFile()) return { via: "precheck", content: "Error: expected a regular file" }
    } catch (error) {
      return { via: "precheck", content: `Error: ${(error as NodeJS.ErrnoException).code ?? "invalid path"}` }
    }
    flags.push(`--allow-fs-read=${path}`)
    if (grant.write) flags.push(`--allow-fs-write=${path}`)
  }

  // 固定入口、空环境。工具参数经标准输入传递，不经过 shell，也不出现在命令行。
  const child = spawnSync(process.execPath, [...flags, join(import.meta.dirname, "worker.ts")], {
    cwd, env: {}, input, encoding: "utf8", timeout: 3000, killSignal: "SIGKILL", maxBuffer: maxBytes,
  })
  // 子进程异常退出时可能已经写完。保留未完成的请求，--resume 会用同一个 position 核对凭证。
  const code = (child.error as NodeJS.ErrnoException | undefined)?.code
  if (code === "ETIMEDOUT") throw new Error("Tool timed out. Resume the run to retry.")
  if (child.error || child.status !== 0) throw new Error("Tool process failed. Resume the run to retry.")
  // 只有子进程实际返回结果才计入沙箱次数。它也可能返回文件不存在等错误。
  return { via: "sandbox", content: child.stdout }
}
