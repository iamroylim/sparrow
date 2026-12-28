import type { DatabaseSync } from "node:sqlite"
import type { Call, Message } from "./agent.ts"

export function approvals(db: DatabaseSync, messages: readonly Message[]) {
  // 一次只执行一个工具。结果写入前，消息数就是这次调用的位置，重启也不变。
  // 即使后面几轮复用了同一个 call.id，位置也已经不同。
  const lookup = db.prepare("SELECT request, decision FROM approvals WHERE position = ?")

  return {
    check(call: Call) {
      const position = messages.length
      const request = JSON.stringify(call)
      const row = lookup.get(position)
      if (!row) {
        // 省略 decision，数据库里就是 NULL，表示还没决定。
        db.prepare("INSERT INTO approvals (position, request) VALUES (?, ?)").run(position, request)
        return
      }
      // 只执行当时展示给人的请求。结果尚未入库时，恢复仍可沿用同一次批准。
      if (row.request !== request) throw new Error("Write request changed")
      if (row.decision === null) return
      if (row.decision === "approve" || row.decision === "reject") return row.decision
      throw new Error("Invalid approval decision")
    },
    pending() {
      const row = lookup.get(messages.length)
      if (row?.decision === null) {
        const call: Call = JSON.parse(String(row.request))
        return { position: messages.length, call }
      }
    },
    decide(position: number, decision: "approve" | "reject") {
      // 只修改当前尚未决定的那一行。旧命令不能批准下一次写入，也不能改掉上次的决定。
      const update = db.prepare("UPDATE approvals SET decision = ? WHERE position = ? AND decision IS NULL")
      if (position !== messages.length || update.run(decision, position).changes !== 1) {
        throw new Error("No pending write at this position")
      }
    },
    allRejected() {
      // 只要批准过一次，就必须验收那次的文件。拒绝后续写入不能掩盖文件丢失。
      const rows = db.prepare("SELECT decision FROM approvals").all()
      return rows.length > 0 && rows.every(row => row.decision === "reject")
    },
  }
}
