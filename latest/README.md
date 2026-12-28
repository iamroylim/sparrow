# v0.8 · It leaves a trace

**Sparrow 花掉了 5 次工具预算，为什么沙箱只返回了 3 次？**

v0.7 的 `--resume` 会接手原来的任务，继续跑剩下的步骤。v0.8 新增 `--trace`，只按顺序展示已经保存的记录。即便原任务接了真实模型，回放也能离线看。

## 第一次实验 · 追踪消失的两次调用

用 Node.js 24 在本目录运行，无需安装依赖或配置密钥。

```sh
node run.ts --loop
```

任务结束后，在同一个目录执行终端里 `Trace` 后面的整条命令。每次的任务 ID 都不同，命令形如 `node run.ts --trace <runId>`。

![五次请求中，两次由规则直接拦截，另外三次由沙箱返回](./trace.svg)

回放中的 `#` 是消息编号。挑三行就能看出区别。

```text
   write_file(extra.txt) → #3 规则拦截 DENIED
   read_file(note.txt) → #5 沙箱返回
   read_file(note.txt) → #9 规则拦截 REPEATED_READ
```

第一次请求写入的文件不在可写名单里。到了第四次请求，模型已经连续两次读过同一个文件，又想读第三遍。两次请求都在主进程被拦下，模型各收到一条解释。加上两次读取和一次写入，正好是 5 条工具结果。第 6 轮模型直接回答，没有再调用工具。

```text
模型回复 6 · 工具结果 5 · 沙箱返回 3
```

[工具预算](./guard.ts#L8-L16)按已保存的工具结果计数，所以这里用了 5 次。等待审批期间还没有结果，不占这一次预算。

## 第二次实验 · 看同一笔审批的前后

运行 `node run.ts --ask`，先执行输出里的 `Trace` 命令。此时会看到下面这行。

```text
write_file(answer.txt) → 等待审批 #4
```

再执行这次任务的 `Approve` 命令，然后重复**同一条** `Trace` 命令。

```text
write_file(answer.txt) → 审批 #4 已批准 → #5 沙箱返回
```

第 4 条消息是模型的写入请求。做决定时已有 4 条消息，所以审批编号为 4。工具返回后才有第 5 条消息。如果改选 `Reject`，第 5 条记录的是人的拒绝，沙箱不会执行这笔写入。

## 必读 · 只看三处

### 1. 正文相同，怎么知道结果来自哪里？ · [agent.ts L12–16](./agent.ts#L12-L16)

假设文件里恰好写着 `Error: DENIED. This file is not writable.`。读文件得到的内容和一次越权写入的错误提示完全相同。看字符串开头会把正常读取也算成越权。

v0.8 让 `guardedCall()` 和 `sandbox()` 在返回正文时多带一个 `via` 字段，记录谁给了结果。

```ts
// 读取文件，文件内容碰巧是错误提示
const fromFile = { via: "sandbox", content: "Error: DENIED. This file is not writable." }

// 写入名单之外的文件，主进程直接拒绝
const fromGuard = { via: "DENIED", content: "Error: DENIED. This file is not writable." }
```

[可写名单检查](./guard.ts#L89-L93)和[子进程返回](./sandbox.ts#L41-L50)分别给出自己的标记。子进程启动前就被拦下的请求不计入沙箱次数。

### 2. 模型也会看到这个字段吗？ · [agent.ts L61–73](./agent.ts#L61-L73)

```diff
- session.append(result)
+ session.append(result, outcome.via)
```

模型仍然只收到原来的 `tool` 消息。可以把 SQLite 的 `messages` 表想成一个数组，每行并排放两个值。左边的 `data` 保存消息，右边的 `via` 留给回放。两者一次写入，避免进程中断时只写了一半。[session.ts L64–75](./session.ts#L64-L75)

### 3. 一轮里请求两个工具，结果怎么配对？ · [trace.ts L45–64](./trace.ts#L45-L64)

```ts
const position = i + 1 + offset
const result = messages[position]
```

假设同一条模型消息同时要求读 A 和写 B。工具依次执行，每完成一个就在数组末尾加一条结果。

| 数组下标 | 保存的消息 | 怎么找到它 |
| --- | --- | --- |
| 0 | 用户任务 | 第一条消息 |
| 1 | 模型要求读 A、写 B | 模型这条消息的下标 `i = 1` |
| 2 | A 的结果 | A 排在第一位，`offset = 0`，所以 `1 + 1 + 0 = 2` |
| 3 | B 的结果 | B 排在第二位，`offset = 1`，所以 `1 + 1 + 1 = 3` |

先按位置找结果，再核对调用 ID。这样即使下一轮又用了同一个 ID，也不会把两轮串起来。若 B 还在等人审批，就用位置 3 查审批表。

## 选读 · 回放能证明什么？

- **只读。** [入口 L55–61](./run.ts#L55-L61) 在加载模型和接手任务前返回。[回放查询 L25–35](./trace.ts#L25-L35) 在同一次只读事务里读取消息和审批。[权限测试 L76–96](./trace-cli.test.ts#L76-L96) 只放行代码和数据库的读取，回放输出仍然相同。
- **只看已存记录。** “沙箱返回”也可能是文件不存在等错误。“最终回复”只说明模型给了答案。回放不检查现在磁盘上的文件，也不会重新验收。它不记录耗时或每次重试。
- **文件已写好，记录却没落库。** 这时只显示“尚无结果记录”。[强制中断实验 L40–58](./crash.test.ts#L40-L58) 展示了这种情况。选择 `--resume` 才会核对写入凭证，继续原任务。
- **进程还持有独占锁。** 等任务暂停或退出后再查看。若 SQLite 本身有未完成的事务需要回滚，回放会提示并退出。正常打开可写会话时 SQLite 才能恢复，见[回滚实验](./crash.test.ts#L61-L81)。`--resume` 还会继续执行待办步骤。

## 运行范围

回放只读启动目录下的 `.sparrow/v0.8/<runId>/state.sqlite`。数据库明文保存消息和审批，请使用可信目录。回放显示合法文件名和内置工具名，不打印用户任务、读写正文、模型回复原文或调用 ID。分享回放前仍需检查文件名。

```sh
node run.ts                  # 自动复制短码
node run.ts --pause          # 读取后暂停，对比 Trace 和 Resume
node run.ts --ask            # 写入前审批
node run.ts --compact        # 拼接四段短码，可追加 --pause
node run.ts --sandbox        # 独立权限实验，不创建任务
node run.ts --remember zh    # 保存语言偏好，也可以用 en
node run.ts --memory         # 查看偏好
node run.ts --forget         # 清除偏好
npm test                     # 本版离线测试
```

`--live` 和 `--ask --live` 支持接入 Chat Completions 服务。设置 `SPARROW_BASE_URL`、`SPARROW_MODEL` 和服务需要的 `SPARROW_API_KEY`。服务会收到任务、偏好提示和选入上下文的工具结果。自定义任务默认只读。沙箱只运行仓库自带的工具，写入恢复需要文件系统支持硬链接。

[权限与预算](./guard.svg) · [跨任务偏好](./memory.svg) · [工作记忆](./context.svg) · [工具沙箱](./sandbox.svg) · [写入审批](./approval.svg) · [返回 Sparrow](../README.md)
