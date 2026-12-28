import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { promisify } from "node:util"
import { run as stream, type Call, type Message, type Model, type Reply } from "./agent.ts"
import { demoModel } from "./demo.ts"
import { chatModel } from "./model.ts"
import { execute } from "./tools.ts"
import { openRun } from "./session.ts"

async function* run(task: string, model: Model, dir: string, maxTurns = 8) {
  const session = openRun(dir, { task, maxTurns, writable: ["answer.txt", "ok.txt"] })
  try {
    yield* stream(session, model)
  } finally {
    session.close()
  }
}

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sparrow-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function call(id: string, name: string, args: object): Call {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } }
}

test("离线演示复制的是文件里的实际内容", async t => {
  const dir = workspace(t)
  writeFileSync(join(dir, "note.txt"), "你好，Sparrow!\n")
  const trace = await Array.fromAsync(run("copy", demoModel, dir))
  assert.deepEqual(trace.map(m => m.role), ["assistant", "tool", "assistant", "tool", "assistant"])
  assert.equal(readFileSync(join(dir, "answer.txt"), "utf8"), "你好，Sparrow!\n")
  assert.equal(trace.at(-1)?.content, "It works!")
})

async function fakeServer(t: TestContext, firstReply: Reply) {
  const requests: { messages: Message[]; tools: unknown[] }[] = []
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST") return res.writeHead(404).end()
    let body = ""
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    const message = requests.length === 1 ? firstReply : { role: "assistant", content: "finished" }
    res.end(JSON.stringify({ choices: [{ message }] }))
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  return { baseURL: `http://127.0.0.1:${address.port}/v1/`, requests }
}

test("一个响应里有多个调用，失败也要按 ID 回填，下一轮可以继续", async t => {
  const dir = workspace(t)
  const batch: Reply = {
    role: "assistant", content: null,
    tool_calls: [
      call("a", "read_file", { name: "missing.txt" }),
      call("b", "write_file", { name: "ok.txt", text: "done" }),
      call("c", "read_file", { name: "ok.txt" }),
    ],
  }
  const { baseURL, requests } = await fakeServer(t, batch)
  const model = chatModel(baseURL, "test")
  const trace = await Array.fromAsync(run("try tools", model, dir))
  assert.equal(trace.at(-1)?.content, "finished")
  assert.equal(requests.length, 2)
  assert.equal(requests[0].tools.length, 2)
  assert.deepEqual(requests[1].messages, [
    { role: "user", content: "try tools" }, batch,
    { role: "tool", tool_call_id: "a", content: "Error: ENOENT" },
    { role: "tool", tool_call_id: "b", content: "Created ok.txt" },
    { role: "tool", tool_call_id: "c", content: "done" },
  ])
})

test("偏好、早期读取和最近三轮一起发给模型，原始历史不变", async t => {
  const dir = workspace(t)
  const session = openRun(dir, { task: "copy", language: "zh" })
  t.after(() => session.close())
  const { baseURL, requests } = await fakeServer(t, {
    role: "assistant", content: null, tool_calls: [call("5", "read_file", { name: "new.txt" })],
  })
  for (const id of ["1", "2", "3", "4"]) {
    session.append({ role: "assistant", content: null, tool_calls: [call(id, "read_file", { name: id + ".txt" })] })
    session.append({ role: "tool", tool_call_id: id, content: id })
  }
  await Array.fromAsync(stream(session, chatModel(baseURL, "test")))
  assert.equal(requests.length, 2)
  for (const [i, { messages }] of requests.entries()) {
    assert.equal(messages[0].role, "system")
    assert.match(messages[0].content!, /Chinese/)
    assert.deepEqual(messages[1], { role: "user", content: "copy" })
    // 两次请求分别有 1、2 个早期读取。每个结果都带着自己的请求，最后三轮原样保留。
    assert.deepEqual(messages.slice(2), session.messages.slice(1, 9 + 2 * i))
  }
  assert.equal(session.messages.length, 12)
  assert.equal(session.messages[0].role, "user")
})

test("模型提前猜了内容，即使工具成功且模型报告完成，默认任务也应失败", async t => {
  const { baseURL } = await fakeServer(t, {
    role: "assistant", content: null,
    tool_calls: [
      call("a", "read_file", { name: "note.txt" }),
      call("b", "write_file", { name: "answer.txt", text: "content of note.txt" }),
    ],
  })
  const cli = promisify(execFile)(process.execPath, [join(import.meta.dirname, "run.ts"), "--live"], {
    cwd: workspace(t),
    env: { SPARROW_BASE_URL: baseURL, SPARROW_MODEL: "test" },
  })
  await assert.rejects(cli, { code: 1, stdout: /Agent: finished/, stderr: /Copy failed/ })
})

test("审批前先核对模型，配置错误不会让批准生效，拒绝后按原 ID 回传给模型", async t => {
  const { baseURL, requests } = await fakeServer(t, {
    role: "assistant", content: null,
    tool_calls: [call("w", "write_file", { name: "answer.txt", text: "第一行\n第二行\u202e" })],
  })
  const cwd = workspace(t)
  const cli = (model: string, ...args: string[]) => promisify(execFile)(process.execPath, [
    join(import.meta.dirname, "run.ts"), ...args,
  ], { cwd, env: { SPARROW_BASE_URL: baseURL, SPARROW_MODEL: model } })
  const { stdout } = await cli("original", "--ask", "--live")
  const id = stdout.match(/^Run: (\w+)$/m)![1]
  assert.doesNotMatch(stdout, /\u202e/)
  assert.ok(stdout.includes('Pending write #2: {"name":"answer.txt","text":"第一行\\n第二行\\u202e"}'))
  // 不给回放进程模型配置，也不应把待审批的正文打印到终端。
  const replay = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "run.ts"), "--trace", id],
    { cwd, env: {} })
  assert.match(replay.stdout, /等待审批 #2/)
  assert.doesNotMatch(replay.stdout, /第一行|第二行/)
  await assert.rejects(cli("other", "--approve", id, "2"), /Model or endpoint changed/)
  assert.match((await cli("original", "--resume", id)).stdout, /Pending write #2/)
  assert.equal(requests.length, 1)
  assert.match((await cli("original", "--reject", id, "2")).stdout, /Write rejected/)
  assert.equal(requests.length, 2)
  const result = requests[1].messages.at(-1)
  assert.ok(result?.role === "tool" && result.tool_call_id === "w")
  assert.match(result.content, /^Error: REJECTED/)
  assert.equal(existsSync(join(cwd, ".sparrow", "v0.8", id, "answer.txt")), false)
})

test("拒绝后一次写入，不能掩盖先前已写入的文件丢失", async t => {
  const { baseURL } = await fakeServer(t, {
    role: "assistant", content: null,
    tool_calls: ["first", "again"].map(id => call(id, "write_file", { name: "answer.txt", text: id })),
  })
  const cwd = workspace(t)
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [join(import.meta.dirname, "run.ts"), ...args],
    { cwd, env: { SPARROW_BASE_URL: baseURL, SPARROW_MODEL: "test" } })
  const { stdout } = await cli("--ask", "--live")
  const id = stdout.match(/^Run: (\w+)$/m)![1]
  assert.match((await cli("--approve", id, "2")).stdout, /Pending write #3/)
  const answer = join(cwd, ".sparrow", "v0.8", id, "answer.txt")
  assert.equal(readFileSync(answer, "utf8"), "first")
  rmSync(answer)
  await assert.rejects(cli("--reject", id, "3"), /Copy failed/)
  await assert.rejects(cli("--resume", id), /Copy failed/)
})

test("拒绝路径穿越、符号链接和覆盖写入", t => {
  const dir = workspace(t)
  const target = join(dir, "note.txt")
  writeFileSync(target, "original")
  symlinkSync(target, join(dir, "link.txt"))
  for (const name of ["../note.txt", target, "link.txt", "note.txt"]) {
    assert.match(execute(dir, call("w", "write_file", { name, text: "changed" }), 1), /^Error:/)
    if (name !== "note.txt") assert.match(execute(dir, call("r", "read_file", { name }), 1), /^Error:/)
  }
  assert.equal(readFileSync(target, "utf8"), "original")
})

test("工具名或参数错误不会执行写操作", t => {
  const dir = workspace(t)
  const invalid = call("w", "write_file", { name: "a.txt" })
  assert.match(execute(dir, invalid, 1), /^Error:/)
  invalid.function.arguments = "{"
  assert.match(execute(dir, invalid, 1), /^Error:/)
  assert.match(execute(dir, call("x", "unknown", { name: "a.txt" }), 1), /^Error:/)
  assert.equal(existsSync(join(dir, "a.txt")), false)
})

test("达到轮数上限后，不再执行无法回传结果的写操作", async t => {
  const dir = workspace(t)
  const model = async (): Promise<Reply> => ({
    role: "assistant", content: null,
    tool_calls: [call("a", "write_file", { name: "a.txt", text: "late" })],
  })
  await assert.rejects(Array.fromAsync(run("loop", model, dir, 1)), /Turn limit/)
  assert.equal(existsSync(join(dir, "a.txt")), false)
})

test("模型返回的调用缺失或 ID 重复时，整批拒绝，不留下半次写入", async t => {
  const write = call("1", "write_file", { name: "a.txt", text: "unexpected" })
  const model = chatModel("http://localhost/v1", "test")
  for (const calls of [[write, null], [write, write], [{ ...write, id: "" }]]) {
    const dir = workspace(t)
    const message = { role: "assistant", content: null, tool_calls: calls }
    t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [{ message }] }))
    await assert.rejects(Array.fromAsync(run("invalid", model, dir)), /Invalid tool call/)
    assert.equal(existsSync(join(dir, "a.txt")), false)
  }
})

test("过滤、截断、无效文本都不能算作成功", async t => {
  const model = chatModel("http://localhost/v1", "test")
  for (const [finish_reason, content] of [["content_filter", "partial"], ["length", "partial"], ["stop", {}]]) {
    const choice = { finish_reason, message: { role: "assistant", content } }
    t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [choice] }))
    await assert.rejects(model([]), /Incomplete response|Missing final text/)
  }
})
