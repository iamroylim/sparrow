# v0.4 · It remembers

**我已经说过喜欢中文回复了。下次启动 Sparrow，还得再说一遍吗？**

v0.3 能接着做上次没做完的任务。v0.4 让一个全新的任务也能用上之前保存的语言偏好。新任务有自己的消息历史，读不到上次的对话和文件。

## 先跑起来

在本目录使用 Node.js 24，无需安装依赖或配置密钥。以下命令都在同一个工作目录执行，每行启动一个新进程。

```sh
node run.ts --remember zh     # 保存中文偏好
node run.ts --memory          # Language: zh
node run.ts                   # Agent: 复制完成！
node run.ts --remember en     # 把原来的偏好改为英文
node run.ts                   # Agent: Copy complete!
node run.ts --forget          # 清除这条偏好
node run.ts                   # Agent: It works!
```

看终端里的 `Agent` 一行。每次任务仍会生成新短码、读写文件并校验内容。偏好只影响最终回复的语言。离线模型按固定规则回复，存取偏好和组装请求都经过真实的运行时。

## 再试一次，任务中途换语言

```sh
node run.ts --remember zh
node run.ts --pause           # 任务 A，保留终端打印的 Resume 命令
node run.ts --remember en
node run.ts                   # 新任务 B，得到英文回复
```

现在执行 **任务 A** 打印的 `Resume` 命令。你会看到中文的「复制完成！」。用 `node run.ts --memory` 查看，当前偏好依然是 `en`。

![启动时复制一份语言偏好，恢复时读取任务自己的记录](./memory.svg)

## 必读 · 跟着一条偏好走

### 1. 把语言存在任务目录外

[run.ts L23–37](./run.ts#L23-L37) 处理管理命令。只有明确执行 `--remember zh` 或 `--remember en` 才会保存偏好。给模型的两个文件工具都没有修改偏好的接口。

[memory.ts L19–33](./memory.ts#L19-L33) 把 SQLite 的 `preferences` 表当成一个能跨进程保留的 JS `Map`。这张表仅用到一个键。

| JS 中的操作 | 对应的 SQL | 结果 |
| --- | --- | --- |
| `set("language", "zh")` | `INSERT OR REPLACE` | 首次新增，再写就替换 |
| `get("language")` | `SELECT` | 读到 `zh`、`en` 或 `undefined` |
| `delete("language")` | `DELETE` | 新任务使用默认回复 |

例如 A 和 B 都从仓库根目录启动，数据就放在这里。实际的任务目录名是随机 ID。

```text
.sparrow/v0.4/
├── memory.sqlite       共享偏好，现在是 en
├── A/state.sqlite      启动 A 时的偏好 zh 和 A 的消息
└── B/state.sqlite      启动 B 时的偏好 en 和 B 的消息
```

### 2. 启动时复制，恢复时沿用

[run.ts L47–61](./run.ts#L47-L61) 只在启动新任务时读取共享偏好。

```ts
const language = resume ? undefined : languagePreference(root)
```

恢复时 `openRun` 的第二个参数也会是 `undefined`。于是它跳过初始化，直接从 A 的 `state.sqlite` 读回原来的 `settings.language`。这里沿用了 v0.2 保存任务配置的逻辑。

### 3. 每次请求都把偏好告诉模型

[agent.ts L77–85](./agent.ts#L77-L85) 沿用 v0.3 的最近三轮窗口。先构造本次请求的消息数组，有语言偏好时再用 `unshift` 在开头加一条固定提示。

```text
任务历史     用户任务  [第 1 轮]  [第 2 轮]  [第 3 轮]  [第 4 轮]
模型请求     语言提示  用户任务   [第 2 轮]  [第 3 轮]  [第 4 轮]
```

提示只出现在发给模型的副本里。即使最早几轮被裁掉，偏好仍然在，也不会每一轮都往历史里追加同一句话。

## 选读 · 可以跳过的细节

- [session.ts L33–53](./session.ts#L33-L53) 把 `language` 和工具权限一起写入任务配置，恢复时用 `JSON.parse` 还原。
- [demo.ts L20–24](./demo.ts#L20-L24) 离线演示从收到的提示选择回复语言。用 `node run.ts --loop` 可以复跑 [v0.3 的越权与重复读取案例](./guard.svg)。
- [memory.test.ts L53–66](./memory.test.ts#L53-L66) 验证修改、清除偏好后恢复旧任务。[agent.test.ts L84–105](./agent.test.ts#L84-L105) 检查真正发到本地模拟 HTTP 服务的消息。运行 `npm test` 可执行全部测试。

## 使用边界

偏好按 **启动命令时的工作目录** 隔离。从仓库根目录运行 `node latest/run.ts` 和 `node v0.4/run.ts` 会共享偏好。进入不同子目录再运行就会各自保存。这里只演示单用户显式记忆，程序不会从对话里自动提取个人信息。

`--forget` 清除工作目录中的语言偏好，已启动任务的配置和历史仍会保留。只在可信目录下使用，`.sparrow/` 中的记录是明文，文件写入恢复需要支持硬链接的文件系统。

接入支持工具调用的 Chat Completions 服务时，设置 `SPARROW_BASE_URL`、`SPARROW_MODEL` 和服务需要的 `SPARROW_API_KEY`，再运行 `node run.ts --live`。自定义任务如 `node run.ts --live "读取 note.txt，告诉我短码的前两位。"` 默认只读。模型服务会收到语言提示、任务和相关工具结果，请确认服务可信。真实模型是否遵循语言偏好取决于模型。

[返回 Sparrow](../README.md)
