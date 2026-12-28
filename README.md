# Sparrow

用 TypeScript 从零写一个小而完整的 Agent Runtime。每一版只回答一个问题，保留一个可以独立运行的目录。

从 [v0.1 模型与工具](./v0.1/README.md) 开始，接着读 [v0.2 中断恢复](./v0.2/README.md)、[v0.3 权限与预算](./v0.3/README.md)，或直接试试 [v0.4 跨任务记忆](./v0.4/README.md)。各版本使用 Node.js 24，默认离线运行。

## 只看这次改了什么

[latest/](./latest/README.md) 从 v0.3 开始跟随开发，文件路径保持不变。每次发布时，同一份代码还会保存在独立的版本目录里。旧版本可以随时运行。

```sh
node latest/run.ts               # 运行当前版本
git diff main -- latest/         # 在开发分支对照上一次发布
git log -p -- latest/agent.ts    # 按提交看核心循环的演变
```

只看 v0.4 的记忆逻辑，可以用 `git diff main -- latest/run.ts latest/memory.ts latest/agent.ts`。合入后，在 `main` 上用 `git diff HEAD^ HEAD -- latest/` 回看最近一次提交。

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
