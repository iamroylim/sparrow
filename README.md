# Sparrow

用 TypeScript 从零写一个小而完整的 Agent Runtime。每一版只回答一个问题，保留一个可以独立运行的目录。

从 [v0.1 模型与工具](./v0.1/README.md) 开始，接着读 [v0.2 中断恢复](./v0.2/README.md)、[v0.3 权限与预算](./v0.3/README.md)、[v0.4 跨任务记忆](./v0.4/README.md)、[v0.5 工作记忆](./v0.5/README.md)、[v0.6 工具沙箱](./v0.6/README.md)、[v0.7 写入审批](./v0.7/README.md)、[v0.8 只读回放](./v0.8/README.md)，或直接试试 [v0.9 离线评测](./v0.9/README.md)。各版本使用 Node.js 24，默认离线运行。

## 只看这次改了什么

[latest/](./latest/README.md) 从 v0.3 开始跟随开发，文件路径保持不变。每次发布时，同一份代码还会保存在独立的版本目录里。旧版本可以随时运行。

```sh
node latest/run.ts --eval           # 重跑四道题
git diff --no-index -- v0.8 latest  # 查看上版至今的变化
git log -p -- latest/agent.ts       # 按提交看核心循环的演变
```

只关心这次的评分规则，可以直接读 [eval.ts](./latest/eval.ts)。直接比较两个目录时，退出码 1 表示找到了差异。

## [v0.1 · It works](./v0.1/README.md)

**模型看不到你的硬盘。那它怎么把一个文件里的内容复制到另一个文件？**

从仓库根目录运行，使用 Node.js 24，无需安装依赖或配置密钥。

```sh
node v0.1/run.ts
```

程序在临时目录里生成一个随机短码。离线演示用脚本模拟模型，每次都真的读写文件。想换成真实模型，可以看[接入说明](./v0.1/README.md#接入真实模型)。

![模型先请求读取短码，运行时回传读取结果，模型再请求写入，最后程序检查两个文件](./v0.1/loop.svg)

这里最重要的是中间那次等待。模型只有收到第一次调用的结果，才知道第二次该写什么。最后一句 `It works!` 来自模型，文件是否一致由程序独立检查。

[读这版的图解和失败案例](./v0.1/README.md) · [看核心循环](./v0.1/agent.ts) · [看测试](./v0.1/agent.test.ts)

## [v0.2 · It survives](./v0.2/README.md)

**如果刚写完文件，进程就被杀掉，重启后应该再写一次吗？**

还是同一个复制任务。这次让进程在读取短码后退出，然后复制终端里 `Resume` 后的命令，在原目录接着跑。

```sh
node v0.2/run.ts --pause
```

SQLite 保存每一条消息。还有一个更棘手的时机，文件已经创建，工具结果却没来得及保存。下面是 [强制退出测试](./v0.2/crash.test.ts) 覆盖的情况。

![进程 A 在写完文件后退出，进程 B 核对硬链接并补齐工具结果](./v0.2/recovery.svg)

[读恢复过程](./v0.2/README.md) · [看核心循环](./v0.2/agent.ts) · [看 SQLite 存储](./v0.2/session.ts)

## [v0.3 · It behaves](./v0.3/README.md)

**模型连续三次要求读同一个文件，运行时该继续读吗？**

```sh
node v0.3/run.ts --loop
```

这个离线案例故意让模型走弯路。它先想多写一个文件，后来又反复读取短码。运行时把每次拒绝的原因都交回模型，模型可以利用上一次结果继续做事。

![五次请求里只执行了三次文件操作，其余两次分别因越权和重复而被拒绝](./v0.3/guard.svg)

[看五次请求的经过](./v0.3/README.md) · [看工具执行前的判断](./v0.3/guard.ts) · [看交替读取的测试](./v0.3/loop.test.ts)

## [v0.4 · It remembers](./v0.4/README.md)

**改了回复语言，一个暂停中的任务恢复时该说哪种语言？**

在同一个工作目录中运行下面的命令。每次启动都是一个新进程。

```sh
node v0.4/run.ts --remember zh
node v0.4/run.ts                # 复制完成！
node v0.4/run.ts --forget       # 清除偏好，后续新任务使用默认回复
```

![共享偏好更新为英文后，新任务用英文，恢复的任务仍用中文](./v0.4/memory.svg)

[跑一次暂停和恢复实验](./v0.4/README.md) · [看偏好如何保存](./v0.4/memory.ts) · [看偏好如何进入模型请求](./v0.4/agent.ts#L75-L85)

## [v0.5 · It stays focused](./v0.5/README.md)

**每轮读一段短码，只保留最近三轮。读完第四段，还能拼出完整答案吗？**

```sh
node v0.5/run.ts --compact
```

程序把随机短码拆成四份。第五轮写入前，Sparrow 从当前任务的历史里找回第一段的读取结果。文件只读一次，验收时用完整短码核对答案。

![v0.5 给最近三轮补回第一轮的短读取，四段拼成 53a64b9c](./v0.5/context.svg)

[跑四段拼接实验](./v0.5/README.md) · [看如何筛选历史](./v0.5/working-memory.ts) · [看模型最终收到的消息](./v0.5/agent.ts#L78-L88)

## [v0.6 · It runs in isolation](./v0.6/README.md)

**只批准读 `note.txt`，工具却去读同目录的 `other.txt`，谁来拦住它？**

```sh
node v0.6/run.ts --sandbox
```

v0.5 在主进程里直接调用工具。v0.6 每次都启动一个受限的 Node.js 子进程。实验把同一份只读授权交给两次调用，让你看到一次成功和一次拒绝。

![两次调用都只获准读 note.txt，第二次请求 other.txt 时 Node 拒绝读取](./v0.6/sandbox.svg)

[跑授权实验](./v0.6/README.md) · [看权限如何传给 Node](./v0.6/sandbox.ts#L14-L36) · [看超时后如何恢复](./v0.6/crash.test.ts#L96-L127)

## [v0.7 · It asks first](./v0.7/README.md)

**模型获准创建 `answer.txt`。我能先看看它打算写什么，再决定要不要写吗？**

```sh
node v0.7/run.ts --ask
```

先运行终端里 `Resume` 后的命令，看看待写内容有没有变。再选 `Approve` 或 `Reject`。每次决定只对当前任务里的这一次写入生效。

![第 4 条消息是写入请求，恢复仍在等待，批准或拒绝之后才有第 5 条工具结果](./v0.7/approval.svg)

[跑审批实验](./v0.7/README.md) · [看主循环在哪停下](./v0.7/agent.ts#L52-L67) · [看如何记住人的决定](./v0.7/approvals.ts#L10-L38)

## [v0.8 · It leaves a trace](./v0.8/README.md)

**复制一个文件，为什么扣了 5 次工具预算，沙箱只返回了 3 次？**

```sh
node v0.8/run.ts --loop
```

在同一个目录执行终端里 `Trace` 后的命令。Sparrow 从 SQLite 读出每次请求的去向。多写一个文件、连续第三次读取短码，都被规则拦住了。两次拒绝都要回给模型，所以都占预算。

![五次请求有两次被规则拦截，其余三次由沙箱回传结果](./v0.8/trace.svg)

[看审批前后的回放](./v0.8/README.md) · [看来源如何保存](./v0.8/agent.ts#L61-L73) · [看如何还原时间线](./v0.8/trace.ts)

## [v0.9 · It measures](./v0.9/README.md)

**明明答案正确，怎么知道 Agent 读错了文件？**

```sh
node v0.9/run.ts --eval
```

四道固定题分别覆盖直接复制、绕路复制、分段拼接和拒绝写入。评分程序既查文件，也核对工具、文件名和返回来源。

![四道固定题的工具结果，绿色代表沙箱返回，橙色代表规则拦截，蓝色代表人工拒绝](./v0.9/eval.svg)

[看评测实验](./v0.9/README.md) · [读评分代码](./v0.9/eval.ts#L51-L65) · [试试猜对答案的反例](./v0.9/eval.test.ts#L27-L39)
