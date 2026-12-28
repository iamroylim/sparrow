import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

// 用户只选语言。发给模型的提示由程序提供，不能把任意文本存成下一次的系统指令。
export const languageHints = {
  zh: "Reply in Chinese unless the user requests another language.",
  en: "Reply in English unless the user requests another language.",
}
export type Language = keyof typeof languageHints

// 同一工作目录下的不同任务共享一份偏好。没有 change 时只查询。
export function languagePreference(root: string, change?: Language | "forget"): Language | undefined {
  const path = join(root, "memory.sqlite")
  if (!existsSync(path) && (!change || change === "forget")) return
  if (change) mkdirSync(root, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path, { readOnly: !change, timeout: 1000 })
  try {
    if (change === "zh" || change === "en") {
      // 可以把这张表看作一个存在磁盘上的 Map。PRIMARY KEY 保证同一个名字只有一条记录。
      db.exec("CREATE TABLE IF NOT EXISTS preferences (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
      // 第一次保存相当于 set("language", "zh")，再次保存会替换原来的值。
      db.prepare("INSERT OR REPLACE INTO preferences VALUES ('language', ?)").run(change)
      return change
    }
    // 首次保存若在建表前中断，磁盘上只有空库。查 SQLite 的表目录，缺表就按未设置处理。
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'preferences'").get()) return
    if (change === "forget") {
      db.exec("DELETE FROM preferences WHERE name = 'language'")
      return
    }
    const value = db.prepare("SELECT value FROM preferences WHERE name = 'language'").get()?.value
    if (value === undefined || value === "zh" || value === "en") return value
    throw new Error("Invalid language in memory. Use --forget to clear it.")
  } finally {
    db.close()
  }
}
