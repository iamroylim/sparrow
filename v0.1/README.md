# v0.1 · It works

**写一个能看见工具结果、再决定下一步的循环。** 这一版只做一件小事，把 `note.txt` 里的随机短码原样复制到 `answer.txt`。

## 先跑一次

以下命令都在 `v0.1/` 目录内执行，使用 Node.js 24。默认离线，无需安装依赖。

```sh
node run.ts
```

每次运行都会新建临时目录，路径显示在终端的 `Workspace` 一行。打开目录就能查看两个文件。示例节选如下，实际短码每次都变。

```text
  → read_file {"name":"note.txt"}
  ← 4cf6c12b
  → write_file {"name":"answer.txt","text":"4cf6c12b"}
  ← Created answer.txt
Agent: It works!
✓ note.txt = answer.txt
```

箭头向右表示模型发出请求，向左表示工具返回结果。离线模式下，[脚本模型](./demo.ts)只决定调用顺序，第二次调用的 `text` 来自第一次读取的结果。

## 一次任务，三次模型调用

![模型、运行时和工具之间的时序图](./loop.svg)

1. **读。** 模型发回一条结构化请求，指定工具名 `read_file` 和参数。运行时把请求记入 `messages`，再让工具读取文件。
2. **写。** 运行时把读到的短码追加到 `messages`，再次调用模型。模型现在可以把这个短码填进 `write_file` 的参数。
3. **停。** 工具报告文件已创建。模型看见结果，回复一段文本，没有再请求工具，循环结束。

图中的 ID 为方便阅读简写成了数字。实际运行时，模型发来 `tool_calls[i].id`，工具结果用同一个 `tool_call_id` 回传。同一轮有多个请求时，即使某一个工具失败，每个调用也都要有自己的结果。

## 代码从哪里读起

先看 [agent.ts](./agent.ts) 里的 `run()`。它是一个异步生成器，调用方用 `for await` 就能看到每一轮的模型回复和工具结果。

```ts
for await (const message of run(task, model, workspace)) {
  console.log(message)
}
```

循环里只有一份对话历史。每轮追加模型的回复，执行它请求的工具，把结果也追加进去。下一轮模型收到的是整段历史。默认最多请求模型 8 轮，最后一轮如果还要求调用工具，程序会在执行前停止。

接着看 [tools.ts](./tools.ts)。工具描述告诉模型怎样传参，`execute()` 决定实际允许做什么。这里仅支持读取和新建普通的 `.txt` 文件，文件名主体限英文字母、数字、下划线和短横线。不能覆盖已有文件，也没有 Shell。工具与运行时处在同一个进程里，临时目录不提供安全沙箱隔离。

最后看 [run.ts](./run.ts)。它负责选择模型、准备临时目录、打印过程，以及验证任务结果。示例目录留在系统临时目录中，方便运行后检查。

## 一次真实的失败

用本地 Qwen3 0.6B 测试时，模型曾在同一轮发出下面两条请求。

```text
→ read_file  {"name":"note.txt"}
→ write_file {"name":"answer.txt","text":"content of note.txt"}
← 1ed8afd9
← Created answer.txt
```

两个工具都执行成功了，任务却失败了。模型在看到 `1ed8afd9` 之前就生成了写入参数。即使运行时按顺序执行这两个工具，已经生成的参数也不会跟着变。

这就是为什么默认任务在最后还要读回 `answer.txt`。即使模型声称成功，只要文件不存在或内容不同，程序就会以非零状态退出。复盘时先看两次请求之间有没有出现读取结果。

## 接入真实模型

[model.ts](./model.ts) 通过 HTTP 调用支持[工具调用的 Chat Completions 接口](https://developers.openai.com/api/docs/guides/function-calling?api-mode=chat)。请求地址是 `SPARROW_BASE_URL` 加上 `/chat/completions`。

例如，已有[本地 Ollama 服务](https://docs.ollama.com/api/openai-compatibility)并安装了支持工具调用的模型时，在当前终端设置服务地址和实际模型名。

```sh
export SPARROW_BASE_URL=http://127.0.0.1:11434/v1
export SPARROW_MODEL=qwen3:0.6b
node run.ts --live
```

上面的命令使用你本机的模型配置。小模型可能提前写入，默认任务照样会校验短码。一次通过校验的本地实验使用了 Qwen3 0.6B Q8_0，温度为 0，种子为 42，并在模型端加了下面的系统提示。这里的 `/no_think` 只用于这次 Qwen 实验。

> You are a helpful file assistant. Call one tool at a time, then wait for the result. /no_think

也可以传入自己的任务，这时程序只展示过程，自定义任务的结果需要自行检查。

```sh
node run.ts --live "读取 note.txt，告诉我短码的最后两位。"
```

如果服务需要认证，通过当前进程的 `SPARROW_API_KEY` 提供密钥。启动前确认服务地址可信，切换服务时清除原密钥。真实模式会把任务和工具结果发送到指定服务。默认离线模式不会发起模型请求。

## 验证

```sh
node --test agent.test.ts
```

测试不依赖外部模型。它们会实际读写临时文件，并用本地 HTTP 服务检查下一次模型请求里有没有完整、正确配对的工具结果。

[返回 Sparrow](../README.md)
