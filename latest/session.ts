import { existsSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { Message, ToolOutcome } from "./agent.ts"
import { approvals } from "./approvals.ts"
import type { Language } from "./memory.ts"

type Settings = {
  language?: Language
  maxTurns?: number
  maxCalls?: number
  writable?: string[]
  askBeforeWrite?: boolean
  demo?: "copy" | "loop" | "compact"
  modelKey?: string
  expected?: string
}
export type Session = ReturnType<typeof openRun>

// 一个任务用一个 state.sqlite 文件。三张表保存三份能跨进程保留的 JS 数据：
//   config   → 一个 Settings 对象，整张表只存一行，例如 { expected: "ffecdd96" }
//   messages → 一个 Message[] 数组，一条消息占一行，按 seq 排列
//   approvals → 一个 Map，按工具调用前的消息数，保存待写内容和人的决定
export function openRun(dir: string, initial?: Settings & { task: string }) {
  const path = join(dir, "state.sqlite")
  // new DatabaseSync 遇到不存在的文件会新建空库。恢复时先检查，避免把输错的 ID 当成新任务。
  if (!initial && !existsSync(path)) throw new Error("Run not found")

  const db = new DatabaseSync(path)
  try {
    // 两个进程若同时读到「还有一次写入没做」，就可能重复执行工具。
    // BEGIN EXCLUSIVE 开启事务并抢占这份数据库的独占锁。
    // PRAGMA locking_mode = EXCLUSIVE 让连接在提交后继续持锁，直到关闭连接或进程退出。
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE")

    // 只有新任务传入 initial。恢复时跳过这一段，避免再插入一次用户消息。
    if (initial) {
      const { task, ...settings } = initial
      if (settings.maxCalls !== undefined && (!Number.isSafeInteger(settings.maxCalls) || settings.maxCalls < 0)) {
        throw new Error("maxCalls must be a non-negative integer")
      }
      // CREATE TABLE 定义列。data TEXT 存 JSON 字符串，seq INTEGER PRIMARY KEY 是唯一行号。
      // 消息只追加、不删除，插入时省略 seq，SQLite 就会依次分配 1、2、3……
      db.exec("CREATE TABLE config (data TEXT); CREATE TABLE messages (seq INTEGER PRIMARY KEY, data TEXT, via TEXT)")
      db.exec("CREATE TABLE approvals (position INTEGER PRIMARY KEY, request TEXT NOT NULL, decision TEXT)")

      // INSERT INTO 每次新增一行。prepare 准备 SQL，? 留给参数，run(value) 绑定值并执行。
      // 用户输入即使含有引号，也会作为数据保存，不会改变 SQL 的含义。
      db.prepare("INSERT INTO config VALUES (?)").run(JSON.stringify(settings))
      db.prepare("INSERT INTO messages (data) VALUES (?)").run(JSON.stringify({ role: "user", content: task }))
    }
    // 事务把建表、写配置、写首条消息当成一组。COMMIT 一起提交，避免只保存了一半。
    db.exec("COMMIT")

    // 新建和恢复共用同一条读取路径。SELECT data FROM config 只取配置表的 data 列。
    // get() 拿第一行，例如 { data: '{"expected":"ffecdd96"}' }。JSON.parse 把内部字符串还原成对象。
    const settings: Settings = JSON.parse(String(db.prepare("SELECT data FROM config").get()?.data))

    // all() 拿到所有行。ORDER BY seq 按写入顺序排列，确保工具请求在它的结果前面。
    // map 后得到模型能直接使用的 Message[]，例如 [用户任务, 模型请求读取, 工具返回短码]。
    const messages: Message[] = db.prepare("SELECT data FROM messages ORDER BY seq").all()
      .map(row => JSON.parse(String(row.data)))

    // 后面每条消息都用同一条 INSERT，所以先准备好，等 append 时再传入具体内容。
    // 同一行保存消息和来源，避免写完消息就崩溃，回放却缺了它的来源。
    const insert = db.prepare("INSERT INTO messages (data, via) VALUES (?, ?)")

    return {
      dir, settings, messages, approvals: approvals(db, messages), running: false,
      append(message: Message, via?: ToolOutcome["via"]) {
        // 初始化事务已经结束，每次 INSERT 都单独提交。先写数据库，成功后才更新内存。
        // 即使进程在这两行之间退出，重启时也能从数据库读回这条消息。
        insert.run(JSON.stringify(message), via ?? null)
        messages.push(message)
      },
      close() { db.close() },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
