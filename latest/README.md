# v0.7 · It asks first

**模型可以写 `answer.txt`。我能先看它准备写的内容，再决定是否执行吗？**

v0.6 检查完可写名单就把请求交给沙箱。v0.7 加了一个可选步骤。带上 `--ask`，Sparrow 会在写入前保存请求，打印文件名和正文，然后退出。你可以关掉终端，稍后回来决定。

## 先做一个实验

在本目录用 Node.js 24 运行。默认离线，无需安装依赖或配置密钥。

```sh
node run.ts --ask
```

每次都会生成新的任务 ID 和短码。下面截取了一次运行中的关键信息。

```text
Run: 4bb8710f8ee53871
Resume: node run.ts --resume 4bb8710f8ee53871
  → read_file
  ← 3585b339
  → write_file
Pending write #4: {"name":"answer.txt","text":"3585b339"}
Approve: node run.ts --approve 4bb8710f8ee53871 4
Reject: node run.ts --reject 4bb8710f8ee53871 4
```

1. 复制**自己终端里** `Resume` 后的命令，在同一个目录执行。预览还是原来那份，`answer.txt` 还没创建。
2. 核对短码和文件名，执行 `Approve` 后的命令。沙箱写入文件，主进程独立核对内容，成功会显示 `✓ note.txt = answer.txt`。
3. 再跑一次 `node run.ts --ask`，这次选 `Reject`。模型收到拒绝结果，离线演示就此结束，目录里不会有 `answer.txt` 或写入凭证。

![四条消息后暂停。恢复只重看预览，批准或拒绝才产生第五条工具结果](./approval.svg)

## 必读 · 为什么不能把“等待审批”当成工具结果？

### 1. 先看主循环的三行变化 · [agent.ts L52–67](./agent.ts#L52-L67)

```ts
const content = guardedCall(session, call)
if (content === undefined) return
// 有确定结果后，才会走到 session.append(result)
```

还记得 v0.2 的 `slice(completed)` 吗？它靠已保存的工具结果数，决定重启后跳过几次调用。

这次数据库里有 4 条消息，最后一条是模型要求写入，数组下标是 3。所以 `completed = 4 - 3 - 1 = 0`，恢复时还得处理这次写入。如果把“等待中”也塞进消息数组，结果数就变成 1，恢复时会直接跳过这次写入。

### 2. 允许写，为什么还要问？· [guard.ts L85–97](./guard.ts#L85-L97)

任务启动时就定好了可写名单和是否需要审批，见 [run.ts L98–105](./run.ts#L98-L105)。这次复制只允许新建 `answer.txt`。

| 模型想做什么 | 运行时怎么处理 |
| --- | --- |
| 写 `extra.txt` | 超出名单，直接返回 `DENIED`，不打扰你 |
| 写 `answer.txt`，请求超过 64 KiB | 直接返回输入过大，不打扰你 |
| 写 `answer.txt`，还没决定 | 保存请求，暂停，暂不扣工具调用次数 |
| 拒绝这次写入 | 把 `REJECTED` 作为一个工具结果交给模型，占一次预算 |
| 批准这次写入 | 交给 v0.6 的沙箱执行。原有的禁止覆盖规则仍然有效 |

### 3. 进程都退出了，决定存在哪？· [approvals.ts L10–23](./approvals.ts#L10-L23)

每个任务有自己的 SQLite 文件。新增的 `approvals` 表可以想成一个保存在磁盘上的 JS Map。这个例子里第一次等待时，它的内容大致如下。

```ts
// 4 是执行前的消息数。为便于阅读，这里把完整工具请求简写成文件名和内容。
new Map([[4, {
  request: { name: "answer.txt", text: "3585b339" },
  decision: null
}]])
```

`null` 表示人还没决定。`--approve` 或 `--reject` 只修改这一行的 `decision`。恢复时会比对完整请求，文件名相同、内容变了也不会沿用原来的批准。模型只会收到执行结果或拒绝结果。

## 选读 · 一次批准到底能用几次？

- **同一批有两次写入。** 第一笔有结果后，消息数从 4 变成 5。旧命令中的 4 就失效了。SQL 里的 `decision IS NULL` 还会阻止重复决定。[更新条件 L32–38](./approvals.ts#L32-L38) · [批量与复用 ID 测试 L40–80](./guard.test.ts#L40-L80)
- **批准后，文件写完但结果还没保存。** 用 `--resume` 恢复，位置仍是 4。原决定仍然有效，工具会核对 `.write-4` 和 `answer.txt`，确认是上次写的同一份文件就补回结果。无需再次批准。[进程强制退出测试 L18–53](./crash.test.ts#L18-L53)
- **拒绝后，模型又提了一次请求。** 拒绝只针对当时那一笔。新请求必须重新审批，仍然受任务的轮数和工具预算限制。[拒绝路径 L63–74](./ask.test.ts#L63-L74)

## 运行范围

直接运行 `node run.ts` 仍然自动复制。程序接入时，在 `openRun` 中设置 `askBeforeWrite: true` 和可写名单。遍历完 `run()` 后，调用 `session.approvals.pending()` 区分等待和结束。等待时关闭会话，稍后重新打开，调用 `session.approvals.decide(position, "approve")` 或 `"reject"`，再运行原任务。可以参考 [CLI 展示预览的代码](./run.ts#L141-L149)。

`node run.ts --ask --live` 用真实模型做同一个复制实验。设置 `SPARROW_BASE_URL`、`SPARROW_MODEL` 和服务需要的 `SPARROW_API_KEY`。恢复时要用相同的服务和模型。请确认服务可信，它会收到任务、偏好提示和选入上下文的工具结果。普通 `--live "自定义任务"` 仍然默认只读。

审批记录和消息明文存放在启动目录的 `.sparrow/v0.7/<runId>/state.sqlite`，与旧版分开。这个本地实验信任能操作该目录的人，没有多用户身份校验。沙箱只运行仓库自带的工具，写入恢复需要支持硬链接的文件系统。

```sh
node run.ts --pause          # 读取后暂停，恢复时自动复制
node run.ts --loop           # 权限和重复读取
node run.ts --remember zh    # 后续新任务使用中文，也可以用 en
node run.ts --memory         # 查看偏好
node run.ts --forget         # 清除偏好
node run.ts --compact        # 拼接四段短码，可追加 --pause
node run.ts --sandbox        # 验证子进程的文件授权
npm test                     # 运行本版离线测试
```

[权限判断](./guard.svg) · [跨任务偏好](./memory.svg) · [工作记忆](./context.svg) · [工具沙箱](./sandbox.svg) · [返回 Sparrow](../README.md)
