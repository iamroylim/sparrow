import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { Call } from "./agent.ts"
import { sandbox } from "./sandbox.ts"

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sparrow sandbox-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function call(tool: string, name: string, text?: string): Call {
  return { id: "test", type: "function", function: { name: tool, arguments: JSON.stringify({ name, text }) } }
}

test("原样读取授权文件，Node 拒绝读取同目录的其他文件", t => {
  const dir = workspace(t)
  const text = "你好，Sparrow！\n第二行\n"
  const grant = { name: "note.txt", write: false }
  writeFileSync(join(dir, "note.txt"), text)
  writeFileSync(join(dir, "sibling.txt"), "未授权文件")

  assert.equal(sandbox(dir, call("read_file", "note.txt"), 0, grant).content, text)
  assert.match(sandbox(dir, call("read_file", "sibling.txt"), 1, grant).content, /ERR_ACCESS_DENIED/)
})

test("只读授权不能创建同名文件，也不会留下写入凭证", t => {
  const dir = workspace(t)
  const grant = { name: "note.txt", write: false }

  assert.match(sandbox(dir, call("write_file", "note.txt", "尝试写入"), 2, grant).content, /ERR_ACCESS_DENIED/)
  assert.deepEqual(readdirSync(dir), [])
})

test("写授权可以创建文件，同一位置重试不重写", t => {
  const dir = workspace(t)
  const target = join(dir, "note.txt")
  const grant = { name: "note.txt", write: true }
  const request = call("write_file", "note.txt", "写入内容\n")

  assert.equal(sandbox(dir, request, 3, grant).content, "Created note.txt")
  assert.equal(readFileSync(target, "utf8"), "写入内容\n")
  assert.equal(readFileSync(join(dir, ".write-3"), "utf8"), "写入内容\n")
  utimesSync(target, 1, 1)
  const before = statSync(target)

  assert.equal(sandbox(dir, request, 3, grant).content, "Created note.txt")
  const after = statSync(target)
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeMs, before.mtimeMs)
  assert.equal(readFileSync(target, "utf8"), "写入内容\n")
})

test("写授权仅限指定文件，其他目标无法创建或改写", t => {
  const dir = workspace(t)
  const sibling = join(dir, "sibling.txt")
  const grant = { name: "note.txt", write: true }
  writeFileSync(sibling, "原始内容")

  assert.match(sandbox(dir, call("write_file", "missing.txt", "新内容"), 4, grant).content, /ERR_ACCESS_DENIED/)
  assert.match(sandbox(dir, call("write_file", "sibling.txt", "新内容"), 5, grant).content, /ERR_ACCESS_DENIED/)
  assert.deepEqual(readdirSync(dir), ["sibling.txt"])
  assert.equal(readFileSync(sibling, "utf8"), "原始内容")
})

test("授权前拒绝目录穿越和符号链接，过长文件名只返回错误码", t => {
  const dir = workspace(t)
  const read = (name: string) => sandbox(dir, call("read_file", name), 0, { name, write: false }).content
  writeFileSync(join(dir, "note.txt"), "original")
  symlinkSync("note.txt", join(dir, "alias.txt"))
  assert.match(read("../note.txt"), /^Error:/)
  assert.match(read("alias.txt"), /^Error:/)
  assert.match(read("x".repeat(300) + ".txt"), /^Error:/)
})

test("按字节限制输入和输出，不写超大请求，也不交付半个文件", t => {
  const dir = workspace(t)
  const name = "note.txt"
  const full = "字".repeat(21845) + "a" // 恰好 65536 字节
  const read = () => sandbox(dir, call("read_file", name), 0, { name, write: false }).content
  const write = sandbox(dir, call("write_file", name, full), 1, { name, write: true }).content
  assert.match(write, /input too large/)
  assert.deepEqual(readdirSync(dir), [])
  writeFileSync(join(dir, name), full)
  assert.equal(read(), full)
  writeFileSync(join(dir, name), full + "b")
  assert.match(read(), /output too large/)
  // 每个无效字节解码后要用 3 个字节传回。超限应给模型一个结果，不能让恢复反复失败。
  writeFileSync(join(dir, name), Buffer.alloc(24000, 0xff))
  assert.match(read(), /output too large/)
})

test("--sandbox 能验证授权和拒绝，不创建任务", t => {
  const cwd = workspace(t)
  const output = execFileSync(process.execPath, [join(import.meta.dirname, "run.ts"), "--sandbox"], {
    cwd, encoding: "utf8", env: {},
  })
  assert.match(output, /note\.txt\) → hello/)
  assert.match(output, /other\.txt\) → Error: ERR_ACCESS_DENIED/)
  assert.deepEqual(readdirSync(cwd), [])
})
