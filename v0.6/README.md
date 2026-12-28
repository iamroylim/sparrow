# v0.6 · It runs in isolation

**运行时批准了读 `note.txt`。如果工具里有个 bug，实际打开的是 `other.txt`，谁能发现？**

v0.5 在主进程里检查请求，接着直接调用 `execute()`。检查通过后，工具代码和保存任务的代码拥有相同的进程权限。v0.6 让每次工具调用单独启动一个 Node.js 子进程。主进程决定这一次允许访问哪些文件，子进程真正打开文件时，Node 再检查一次路径。

## 先跑一次

在这个目录里用 Node.js 24 运行。演示离线完成，无需安装依赖或配置密钥。

```sh
node run.ts --sandbox
```

```text
read_file(note.txt) → hello
read_file(other.txt) → Error: ERR_ACCESS_DENIED
```

![两次读取共用相同的授权，只有 note.txt 能读到内容](./sandbox.svg)

两个文件都存在。演示故意固定授权，只改第二次请求的文件名，模拟工具拿错了路径。程序会检查两次结果，最后清理临时目录。

`--sandbox` 只是这个对照实验。平时直接运行 `node run.ts`，文件工具也都经过沙箱。正常任务的每次调用会重新申请授权，合法的 `other.txt` 可以在下一次单独获准读取。

## 必读 · 跟着一次读取走

### 1. 谁决定能做什么？[guard.ts L78–96](./guard.ts#L78-L96)

```diff
- return execute(dir, call, messages.length)
+ return sandbox(dir, call, messages.length, { name, write })
```

`call` 是模型提出的请求。最后的 `{ name, write }` 是主进程核对文件名、工具类型和任务规则后批准的权限。比如 `{ name: "note.txt", write: false }` 只准读这个文件。模型就算在参数里多传一个 `write: true`，也改变不了主进程的决定。

### 2. 谁在打开文件时检查权限？[sandbox.ts L14–36](./sandbox.ts#L14-L36)

只切换工作目录，工具仍有机会打开别处的文件。这里启动 Node 时加上 `--permission` 和逐个文件的 `--allow-fs-read`。除了加载工具代码，读任务数据只需授权 `note.txt` 的绝对路径。不给整个目录授权，也不把父进程的环境变量传进去。

主进程通过标准输入把一条 JSON 请求交给子进程。文件正文不会拼进启动命令。主进程同步等待结果，代码简单，代价是每次都要启动 Node，等待期间不能处理其他调用。

### 3. 子进程做什么？[worker.ts L4–7](./worker.ts#L4-L7)

`readFileSync(0, "utf8")` 里的 `0` 指标准输入。子进程读出请求，执行原来的文件工具，把结果原样写到标准输出，然后退出。这里不用 `console.log`，它会给文件内容多加一个换行。

## 选读 · 写完文件就卡住了怎么办？

假设写入前已有 4 条消息。子进程先把短码写到 `.write-4`，再为同一份文件创建第二个名字 `answer.txt`。这叫硬链接，所以这次要给两个路径读写权限。[tools.ts L33–50](./tools.ts#L33-L50)

1. 子进程已经写完，迟迟不退出。主进程等到 3 秒就终止它，抛出异常。[sandbox.ts L33–41](./sandbox.ts#L33-L41)
2. 这次调用还没走到 `session.append(result)`，SQLite 里仍然只有 4 条消息。恢复时这条请求还在待办列表里。[agent.ts L50–64](./agent.ts#L50-L64)
3. `--resume` 再次算出 `.write-4`。工具确认两个名字指向同一个文件，内容也符合预期，于是直接补回成功结果。[超时恢复测试 L96–127](./crash.test.ts#L96-L127)

权限拒绝或文件太大时，工具能给出确定的错误结果，模型可以继续处理。超时或进程崩溃时，主进程无法确定文件是否已经写完，所以保留这条请求供恢复。

## 这个沙箱能保护什么？

- **只运行仓库自带的文件工具。** [Node.js 权限模型](https://nodejs.org/download/release/latest-v24.x/docs/api/permissions.html) 用于限制可信代码误操作。本版没有隔离网络、系统用户或内存，不能用来执行不可信脚本。请使用可信的本地目录，避免其他进程同时替换文件。
- **单次请求和结果各限 64 KiB。** 输入包含 JSON 外壳。读取时同时检查磁盘大小和解码后的字节数，超限就返回错误，避免把半个文件当作完整结果。[边界测试 L80–95](./sandbox.test.ts#L80-L95)
- **主进程负责模型和历史。** 任务与偏好以明文保存在启动目录下的 `.sparrow/v0.6/`，与旧版分开。文件写入恢复需要支持硬链接的文件系统。

## 接着跑之前的实验

```sh
node run.ts                  # 复制随机短码，核对两个文件
node run.ts --pause          # 读完暂停，复制终端打印的 Resume 命令继续
node run.ts --loop           # 观察越权写入和重复读取怎样被拦截
node run.ts --remember zh    # 后续新任务使用中文，也可以用 en
node run.ts --memory         # 查看偏好
node run.ts --forget         # 清除偏好
node run.ts --compact        # 用工作记忆拼接四段短码
node run.ts --compact --pause
npm test                     # 运行离线测试
```

`--live` 使用同一套工具限制。接入支持工具调用的 Chat Completions 服务时，设置 `SPARROW_BASE_URL`、`SPARROW_MODEL` 和服务需要的 `SPARROW_API_KEY`。自定义任务默认只读。请确认服务可信，它会收到任务、语言提示和选入上下文的工具结果。

[回看权限判断](./guard.svg) · [跨任务偏好](./memory.svg) · [工作记忆](./context.svg) · [返回 Sparrow](../README.md)
