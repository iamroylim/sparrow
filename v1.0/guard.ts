import { lstatSync } from "node:fs"
import { join } from "node:path"
import type { Call, ToolOutcome } from "./agent.ts"
import type { Session } from "./session.ts"
import { sandbox, toolInput } from "./sandbox.ts"
import { validName } from "./tools.ts"

// 一轮模型回复可以要求执行很多工具。先算整批能否执行，避免预算只够写第一个文件。
export function checkBudget(session: Session, pending: number) {
  // 例如中途退出时已存 2 个结果，还差 1 个。这里只算 2 + 1，不能把整批再加一遍。
  const used = session.messages.filter(m => m.role === "tool").length
  const limit = session.settings.maxCalls ?? 6
  if (used + pending > limit) {
    throw new Error(`Tool budget exceeded: ${used} used + ${pending} pending > ${limit}`)
  }
}

// 只看实际文件名。换一个调用 ID、给 JSON 加空格都不能算新请求。
export function filename(call: Call): string | undefined {
  try {
    const name = JSON.parse(call.function.arguments)?.name
    if (validName(name)) return name
  } catch {
    // 格式错误的请求没有可授权的文件名。
  }
}

// 硬链接或大小写差异可能让两个名字指向同一个文件。设备号和文件编号相同才算同一份。
function fileKey(dir: string, name: string) {
  try {
    const file = lstatSync(join(dir, name), { bigint: true })
    if (file.isFile()) return `${file.dev}:${file.ino}`
  } catch {
    // 文件还不存在时先按名字计数。具体错误仍由工具返回。
  }
  return name
}

function checkRead({ dir, messages }: Session, target: string) {
  // flatMap 把各轮的请求 [A, B] 和 [C] 摊成 [A, B, C]。
  // 工具串行执行且每次都有结果，所以 results[i] 一定对应 calls[i]，不用跨轮匹配 ID。
  const calls = messages.flatMap(m => m.role === "assistant" ? m.tool_calls ?? [] : [])
  const results = messages.filter(m => m.role === "tool")
  // seen.get(key) 是这个文件上次返回的内容，不同文件分开比较。
  const seen = new Map<string, string>()
  let lastRead: string | undefined
  let repeats = 0
  let stalled = 0

  function blockReason(key: string): ToolOutcome | undefined {
    if (lastRead === key && repeats >= 2) {
      return { via: "REPEATED_READ", content: "Error: REPEATED_READ. Use the previous result or change tools." }
    }
    // 只有读过的目标才会被拦。A、B 来回读没进展时，第一次读 C 仍然有价值。
    if (stalled >= 2 && seen.has(key)) {
      return { via: "NO_PROGRESS", content: "Error: NO_PROGRESS. Try a new file or finish." }
    }
  }

  for (const [i, result] of results.entries()) {
    const call = calls[i]
    const name = filename(call)
    if (!name) continue
    if (call.function.name === "write_file" && result.content === `Created ${name}`) {
      // 刚创建的文件可能原先不存在。让模型重新读它，保留其他文件的记录。
      seen.delete(fileKey(dir, name))
      repeats = stalled = 0
    }
    if (call.function.name !== "read_file") continue
    const key = fileKey(dir, name)
    // 回放时也走同一条规则。被拦的请求只消耗预算，拒绝消息不能算成新的文件内容。
    if (blockReason(key)) continue
    repeats = key === lastRead ? repeats + 1 : 1
    lastRead = key
    // A、B、A、B 没有连续重复请求，但最后两次都没读到新内容。
    stalled = seen.get(key) === result.content ? stalled + 1 : 0
    seen.set(key, result.content)
  }
  return blockReason(fileKey(dir, target))
}

export const rejectedWrite = "Error: REJECTED. User declined this write."

export function guardedCall(session: Session, call: Call): ToolOutcome | undefined {
  const { dir, messages, settings } = session
  const name = filename(call)
  if (!name) return { via: "INVALID", content: "Error: invalid file name" }
  const write = call.function.name === "write_file"
  if (write) {
    // 允许写哪些文件由启动任务的人决定。模型自己传入的参数不能扩大权限。
    if (!Array.isArray(settings.writable) || !settings.writable.includes(name)) {
      return { via: "DENIED", content: "Error: DENIED. This file is not writable." }
    }
    // 先过可写名单，再问人。即使人同意，也只能在原来的沙箱里写这一个文件。
    if (settings.askBeforeWrite) {
      if (typeof JSON.parse(call.function.arguments).text !== "string") {
        return { via: "INVALID", content: "Error: text must be a string" }
      }
      if (!toolInput(call, messages.length)) return { via: "TOO_LARGE", content: "Error: tool input too large" }
      const decision = session.approvals.check(call)
      if (decision === undefined) return
      if (decision !== "approve") return { via: "REJECTED", content: rejectedWrite }
    }
  } else if (call.function.name === "read_file") {
    const reason = checkRead(session, name)
    if (reason) return reason
  } else {
    return { via: "DENIED", content: "Error: DENIED. Unknown tool." }
  }
  // 只把这一次批准的文件和读写方式交给沙箱，不传整个任务的可写名单。
  return sandbox(dir, call, messages.length, { name, write })
}
