import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openRun } from "./session.ts"

function history(dir: string, steps: [string, object, string][], finished: boolean) {
  const { messages, close } = openRun(dir)
  close()
  assert.equal(messages.length, 1 + steps.length * 2 + Number(finished))
  assert.equal(messages[0].role, "user")
  for (const [i, [tool, args, content]] of steps.entries()) {
    const [request, result] = messages.slice(1 + i * 2, 3 + i * 2)
    assert.ok(request.role === "assistant" && request.tool_calls?.length === 1)
    const [call] = request.tool_calls
    assert.equal(call.function.name, tool)
    assert.deepEqual(JSON.parse(call.function.arguments), args)
    assert.deepEqual(result, { role: "tool", tool_call_id: call.id, content })
  }
  return messages
}

for (const pause of [false, true]) {
  test(pause ? "--compact 暂停后恢复只写答案，保留四次读取" : "--compact 按顺序读取四段并拼接", t => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "sparrow-compact-"))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    const cli = (...args: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, "run.ts"), ...args], {
      cwd, encoding: "utf8", env: {}, stdio: "pipe", timeout: 10_000,
    })
    cli("--remember", "zh")
    const log = cli("--compact", ...(pause ? ["--pause"] : []))
    const id = log.match(/^Run: (\S+)$/m)?.[1]
    assert.ok(id)
    const dir = join(cwd, ".sparrow", "v0.6", id)
    assert.equal(log.match(/^Workspace: (.+)$/m)?.[1], dir)
    const reads: [string, object, string][] = [1, 2, 3, 4].map(i => {
      const name = `part${i}.txt`
      const content = readFileSync(join(dir, name), "utf8")
      assert.equal([...content].length, 2)
      return ["read_file", { name }, content]
    })
    const name = "answer.txt"
    const text = reads.map(([, , content]) => content).join("")
    const answer = join(dir, name)
    if (pause) assert.equal(existsSync(answer), false)
    const saved = pause ? history(dir, reads, false) : []
    assert.match(pause ? cli("--resume", id) : log, /^Agent: 复制完成！$/m)
    const complete = history(dir, [...reads, ["write_file", { name, text }, `Created ${name}`]], true)
    assert.deepEqual(complete.slice(0, saved.length), saved)
    assert.equal(readFileSync(answer, "utf8"), text)
  })
}
