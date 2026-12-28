import { existsSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { Call, Message, ToolOutcome } from "./agent.ts"
import { filename } from "./guard.ts"

// 只显示内置工具名和合法文件名。任务、写入正文、工具输出和模型回复都留在本地数据库里。
function describe(call: Call) {
  const tool = call.function.name
  if (tool !== "read_file" && tool !== "write_file") return "未知工具"
  return `${tool}(${filename(call) ?? "无效文件名"})`
}

const labels: Record<ToolOutcome["via"], string> = {
  sandbox: "沙箱返回",
  precheck: "预检拦截",
  DENIED: "规则拦截 DENIED",
  REPEATED_READ: "规则拦截 REPEATED_READ",
  NO_PROGRESS: "规则拦截 NO_PROGRESS",
  INVALID: "参数无效 INVALID",
  TOO_LARGE: "请求过大 TOO_LARGE",
  REJECTED: "已回填 REJECTED",
}

export function trace(dir: string): string {
  const path = join(dir, "state.sqlite")
  if (!existsSync(path)) throw new Error("Run not found")
  // openRun 要拿写锁。回放只读，用同一次事务看消息和审批，避免两张表读到不同时间的状态。
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec("BEGIN")
    const rows = db.prepare("SELECT data, via FROM messages ORDER BY seq").all()
    const messages: Message[] = rows.map(row => JSON.parse(String(row.data)))
    const decisions = new Map(db.prepare("SELECT position, decision FROM approvals").all()
      .map(row => [row.position, row.decision]))

    const lines: string[] = []
    let turns = 0, results = 0, sandboxReturns = 0
    for (const [i, message] of messages.entries()) {
      if (message.role === "user") lines.push(`#${i + 1} 用户任务`)
      if (message.role !== "assistant") continue
      const calls = message.tool_calls ?? []
      turns++
      lines.push(`#${i + 1} 模型 · 第 ${turns} 轮${calls.length ? "" : " · 最终回复"}`)
      for (const [offset, call] of calls.entries()) {
        // 工具串行回填。执行前有 4 条消息，审批编号就是 4，结果在 messages[4]（第 5 条）。
        // 同一轮有多个请求时，第二个再加 1。跨轮复用 call.id 也不会串到别的结果。
        const position = i + 1 + offset
        const decision = decisions.get(position)
        const steps = [describe(call)]
        if (decision === null) steps.push(`等待审批 #${position}`)
        if (decision === "approve") steps.push(`审批 #${position} 已批准`)
        if (decision === "reject") steps.push(`审批 #${position} 已拒绝`)

        const result = messages[position]
        if (result) {
          if (result.role !== "tool" || result.tool_call_id !== call.id) throw new Error("Mismatched tool result")
          const via = rows[position].via as ToolOutcome["via"] | null
          results++
          if (via === "sandbox") sandboxReturns++
          steps.push(`#${position + 1} ${via ? labels[via] : "结果已记录"}`)
        } else if (decision !== null) {
          // 文件可能刚写完就崩溃。没有结果记录时，不能断言工具从未执行。
          steps.push("尚无结果记录")
        }
        lines.push("   " + steps.join(" → "))
      }
    }
    lines.push(`模型回复 ${turns} · 工具结果 ${results} · 沙箱返回 ${sandboxReturns}`)
    return lines.join("\n")
  } catch (error) {
    // SQLITE_READONLY_ROLLBACK。上次写入中断，SQLite 需要回滚日志。回放不能代替用户写库。
    if (error instanceof Error && "errcode" in error && error.errcode === 776) {
      throw new Error("SQLite 需要回滚未完成的事务，暂时无法只读回放。恢复数据库后再试。")
    }
    throw error
  } finally {
    db.close()
  }
}
