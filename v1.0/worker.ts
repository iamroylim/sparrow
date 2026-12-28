import { readFileSync } from "node:fs"
import { execute } from "./tools.ts"

// 每个进程只接一条请求。标准输出只传工具结果，避免日志混入文件内容。
if (!process.permission) throw new Error("Tool worker requires --permission")
const { call, position } = JSON.parse(readFileSync(0, "utf8"))
process.stdout.write(execute(process.cwd(), call, position))
