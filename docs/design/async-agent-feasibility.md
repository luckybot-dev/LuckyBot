# 异步执行架构可行性验证：一套 pi-durable 引擎 + 多种能力配置

状态：调研结论（2026-12-06），附原型测试。未实现，未部署。

被验证的方向：不另造第二个后台 agent 引擎，复用 `work` 已经在用的 `@earendil-works/pi-durable`（1.5.2），按能力配置（profile）区分：

- `coding`：现有 work，沙箱 shell + 文件，维护者门槛不变。
- `chat`：没有 shell，只有经宿主代理的插件工具（如 `musicgo_*`），令牌留在宿主；所有成员可触发；可用便宜模型；独立会话。

主模型先在群里回应，把任务交给后台；后台结束后结果作为事件交回主模型，由主模型决定说什么。

## 证据来源

- pi-durable 类型声明与编译后源码：`node_modules/@earendil-works/pi-durable/dist/`，下文简写为 `pd/`。`pd/harness/types.d.ts` 是公开 API 的主体。
- 原型测试：`src/work/async-agent.prototype.test.ts`（9 个用例，全部通过）。用 pi-ai 自带的 faux provider 模拟模型，存储用生产同款的 sqlite 文件（`openNodeSqliteStorage`），“重启”= `harness.close()` 后在同一文件上重新 `Harness.open()` + `resume()`。不联网、不调用真实模型。

  ```bash
  mise exec node@24 -- pnpm vitest run src/work/async-agent.prototype.test.ts
  ```

下文的“实验”都指这个文件里同名的用例。

## 结论一览

| # | 问题 | 结论 |
|---|---|---|
| 1 | 插件工具接进 pi-durable、按 profile 给工具集 | **可行** |
| 2 | 重放与幂等 | **可行**，但要给插件 SDK 加一个幂等键入口；MusicGo 现在每次调用都会生成新键 |
| 3 | 运行中追加指示 | **可行**（`whenBusy: "steer"`） |
| 4 | 完成事件的可靠性 | **可行**：`work` 类型已经可靠；`plugin_tool` 重启即丢，chat profile 应走 `work` 的方式 |
| 5 | 预算与取消 | **部分可行**：轮数、单次请求超时、取消都有；没有内置 token 上限，可以用钩子补；**现有 `kill_task` 停不掉正在跑的 work run**（已有缺陷） |
| 6 | 触发门槛 | **可行**：chat profile 用一个不在 `SHELL_TOOL_NAMES` 里的新工具；shell 从构造上就不存在 |

---

## 1. 插件工具能否接进 pi-durable 会话

**结论：可行。** 执行留在宿主进程，不经沙箱；工具集可以按会话区分。

### 证据

- pi-durable 的工具就是一个带 `execute(args, api, context)` 的普通对象（`ToolRegistration`，`pd/harness/types.d.ts:285-318`）。`execute` 在打开 Harness 的进程里直接调用。`api.env` 是可选的：Harness 没配 `env` 时它就是 `undefined`（`types.d.ts:200-201`，`650`）。所以包装 `PluginTool` 只需要把 `execute` 转过去：`tool.execute(args, context.abortSignal)`，插件闭包里的令牌和 HTTP 客户端都留在宿主。
- 工具放进 `defineExtension({ name, tools })`，再用 `registry.install()` 装进注册表（`types.d.ts:352-361`，`387-392`）。会话通过 `AgentState.extensions`（数组表示“恰好选这些”）、`tools`、`modelTools` 选择可见的工具（`types.d.ts:398-418`），这些状态是**按会话存储**的。不在所选工具里的调用会解析失败，返回 `tool_unavailable` 错误结果（`pd/harness/tool.js:59-62`，`212-216`：只在 `agent.tools` 里找）。
- **实验** `profiles > runs bridged plugin tools in-process and gives each conversation only its profile tools`：
  - 一个 Harness（不传 `env`）里装两个扩展：`profile.chat.musicgo`（桥接的 `musicgo_search`）和 `profile.coding`（假 `bash`）；
  - 两个会话分别选其中一个。模型每次请求能看到的工具：chat 会话只有 `['musicgo_search']`，coding 会话只有 `['bash']`；
  - 桥接工具在宿主进程执行，读到了宿主闭包里的“令牌”，整个过程没有构建 env。
- 桥接实现见测试里的 `bridgePluginTool`（约 20 行）。

### 按会话还是按任务

- **按会话：直接支持**，上面的实验证明了这一点。
- **按任务（同一会话不同 run 用不同工具）：有限支持。** `conversation.configure()` 可以在提交前改 `extensions`/`model`/`maxTurns`。现有 `src/work/session.ts:186-193` 每次提交前都调用它，但它改的是会话状态，run 进行中改的效果没有验证。不建议这样用，profile 应当对应独立会话。

### 推荐形态

chat profile **单独开一个 Harness 和 sqlite 文件**（例如 `<work.dir>/<chatId>/chat.sqlite`），不传 `env`，注册表里只装插件桥接扩展，不装 `CodingTools`。比“同一 Harness 两个会话”更好：shell 工具在这个进程对象里根本不存在，模型幻觉出 `bash` 也只会得到 `tool_unavailable`；两个 profile 的上下文、压缩、重放互不影响。代价只是多一个 sqlite 文件。

---

## 2. 重放与幂等

**结论：可行。** 已完成的调用不会重跑；中断的调用按工具声明的 `replay` 决定是否重跑，有稳定 ID 可以生成幂等键。**但插件 SDK 目前没有让宿主传入幂等键的入口，MusicGo 每次 `execute` 都生成新的随机键，这一点必须先改。**

### 持久化边界（读源码 + 实验）

- 每个工具调用是一个独立的持久任务 `pi.tool`。执行前先提交“意图”（checkpoint `phase: "execute"`，含最终参数和 `replay` 策略），再调用 `execute`（`pd/harness/tool.js:107-111`）。结果以结果条目的形式写入会话，任务随之终结（同文件 `settle`）。
- 恢复时，只有停在 `execute` 阶段（已记意图、未写结果）的调用会进入恢复分支（`tool.js:114-141`）：
  - 存储的策略和当前工具定义**都是** `replay: "safe"`，就用同样的参数再跑一次；
  - 否则（默认 `unsafe`，`types.d.ts:287`）不重跑，直接写错误结果：“Tool X was interrupted and may have partially run”。
- 模型请求：一个正在进行的请求如果碰上**崩溃**，算一次失败尝试，按 retry 策略重试；碰上 **close**（正常关闭），会重新发送（README “Crash loops”，`README.md:216`）。连续被切断 `restartLimit` 次（默认 5）后任务直接结束，不会无限循环。
- 进度（流式文本、工具输出）是延迟提交，默认最多在内存里停 1 秒（`ProgressPolicy.persistWithinMs`，`types.d.ts:541-552`）。崩溃最多丢这么多进度，不丢已经落库的结果。

### 实验

`replay across a restart`：一轮里同时调用 `musicgo_search`（立即完成）和 `musicgo_enqueue`（阻塞），在 enqueue 执行中关闭 Harness，再重新打开：

| 用例 | search 执行次数 | enqueue 执行次数 | 模型最终看到的 enqueue 结果 |
|---|---|---|---|
| `unsafe` | 1 | 1 | `interrupted ... may have partially run` |
| `safe` | 1 | 2，两次幂等键相同（`<taskId>:call-e`） | `{"status":"queued"}` |

两例中，用相同 `requestId` 重新提交都会拿回同一个 submission（`sameSubmission === true`）。这正是现有 `src/work/task.ts` 崩溃恢复依赖的去重机制。

### 稳定 ID

- `api.callId` 是模型给出的工具调用 ID，存在 assistant 条目里，重放时不变；`api.taskId` 是持久任务 ID（`types.d.ts:191-193`）。
- `api.memo(name, candidate)` 把一个值记在工具任务上，重跑时读回同一个值（`types.d.ts:229-230`）。原型用 `memo('luckybot.idempotencyKey', \`${taskId}:${callId}\`)` 生成键，实验证明两次执行拿到同一个键。

### 缺口：插件 SDK

- `PluginTool.execute(input, signal?)`（`plugins/src/sdk/types.ts:63-74`）没有幂等键参数。
- MusicGo 的写操作每次调用都执行 `generateKey()` → `randomUUID()`（`plugins/src/musicgo/tools.ts:144`，`331`/`372`/`396`/`497`），所以即使宿主重跑时用的是同一个调用 ID，发给服务器的 `Idempotency-Key` 也是新的，会**重复点歌**。
- 需要一个增量的 SDK 改动（不升 `sdkVersion`）：
  - `execute(input, signal?, call?: { idempotencyKey?: string })`；
  - `PluginTool.replay?: 'safe' | 'unsafe'`。

  MusicGo 优先使用 `call.idempotencyKey`，只读工具（`now_playing`、`search`）和带幂等键的写工具标为 `safe`。没标 `safe` 的工具保持默认 `unsafe`：重启后模型会看到“可能已部分执行”，这时应该先查 `musicgo_now_playing` 再决定是否重做。这个默认值是安全的。

---

## 3. 运行中追加指示

**结论：可行。**

- `submit({ type: "input", content, whenBusy: "steer" })` 会把消息放在**当前工具轮结束之后**，并入正在跑的 run（`types.d.ts:31-42`；README `README.md:535-543`）。`whenIdle: "reject"` 可以保证“只在有 run 时插话，空闲时不另起 run”（抛 `ConversationIdle`）。
- 另外两种模式：
  - `whenBusy: "followUp"`：排队，等当前 run 结束后开新 run（现有 work 用的就是这个，`src/work/session.ts:199`）；
  - `whenBusy: "reject"`：忙时直接拒绝（`ConversationBusy`）。
- **实验** `steer > places a steer after the current tool round, inside the same run`：
  - run 卡在 `musicgo_enqueue` 时提交 steer “chat: play something quieter”；
  - 工具完成后，第二次模型请求的最后一条 user 消息正是这句 steer；
  - 整个过程只有两次模型调用，同一个 run 给出回答，steer 的 submission 也随之 `done`。

落地方式：群里有人说“换点安静的”，主模型照常被唤醒；如果它判断应当转告后台，就再调用一次委派工具，工具发现该 chat 会话忙，就用 `steer` 提交。不需要后台自己读群聊，这样也满足“后台看不到群聊”的边界。

---

## 4. 完成事件的可靠性

**结论：可行。** `work` 类型已经做到重启后仍能投递；`plugin_tool` 做不到。chat profile 应当复用 `work` 的模式。

### 现有两种任务的对比（`src/background-task/manager.ts`）

公共部分：两种任务都在 `background_tasks` 表有一行。完成时，“标记完成 + 写入 runtime 事件”在**同一个 SQLite 事务**里提交（`manager.ts:70-84`），之后才推入 Pipeline 唤醒 Driver（`manager.ts:105-107`）。Driver 的“已处理水位”来自库里最后一次 turn response / probe 的时间（`src/driver/index.ts:77-80`），所以已经落库但还没被处理的完成事件，重启后仍然在水位之后，会照常唤醒。

| | `work`（`src/work/task.ts`） | `plugin_tool`（`src/background-task/plugin-tool.ts`） |
|---|---|---|
| 运行体在哪 | pi-durable 的 sqlite，run 本身持久，`harness.resume()` 后继续（`session.ts:165`） | 进程内的 Promise |
| checkpoint | `{ submissionId }`：正常关机时 `pause()` 写入（`task.ts:89-93`）；崩溃时为 null，恢复时用同一个 `requestId` 重新提交，由 pi-durable 去重（`task.ts:59-67`；实验 `sameSubmission`） | 无，`pause()` 返回 null |
| 重启后 | `recover` → 等待 submission。已经结束的 run 立即拿到答案（实验 `keeps a settled answer readable after reopening the store`），然后照常走完成流程 | `recover` 直接以 “interrupted: runtime restarted” 完成（`plugin-tool.ts:127-138`），结果丢失 |
| 结果大小 | 摘要截到 4000 字，全文写入文件，可用 `read_task_output` 读 | 同左 |

chat profile 把运行体放在 pi-durable 里，外面用与 `work` 相同的跟随任务（只换 session 对象），就能直接继承上表左列的可靠性。

**一个小问题：** `recoverTasks` 恢复时按完整的 `timeoutMs` 重新计时（`manager.ts:199-234` → `wireTaskLifecycle`），没有扣掉已经用掉的时间。所以“总时长上限”在跨重启时会被放宽。要严格限制，就用 `row.startedMs` 算剩余时间。

---

## 5. 预算与取消

**结论：部分可行。** 大部分能力是内置的，token 上限需要自己补，现有取消路径有缺陷。

| 能力 | 状态 | 依据 |
|---|---|---|
| 按会话设模型 | 内置 | `AgentState.model` / `configure({ model })`（`types.d.ts:394-396`）；现有 `session.ts:186-193` 已经在用 |
| 最大轮数 | 内置 | `maxTurns`：达到上限的那一轮执行完工具后，run 以 `unanswered` / `turn_limit` 结束（`types.d.ts:423-427`）。**实验** `ends a run at maxTurns as unanswered turn_limit`：`maxTurns: 2` 时工具恰好执行 2 次 |
| 单次请求超时、重试 | 内置 | `HarnessSettings.stream.timeoutMs`、`retry`（`types.d.ts:493-516`，`564-569`） |
| 总时长 | 宿主负责 | 由后台任务管理器的 `timeoutMs` 触发 kill（见下面的取消） |
| token / 费用上限 | **无内置，可用钩子补** | 用量按会话累计在 `pi.usage` 文档（`pd/harness/usage.d.ts:6-12`）。**实验** `ignores a throwing beforeRequest hook`：`beforeRequest` 钩子抛错只会进 `onReport`，run 照常跑完，**不能用来拦截**。**实验** `enforces a token cap with an afterTool hook`：`afterTool` 钩子读 `pi.usage`，超限时返回 `control.terminate: true`，run 在这一轮之后结束，不再请求模型（只调用了 1 次模型）。注意：费用依赖模型定义里的 `cost`，现有 `model-provider.ts` 全部填 0，所以目前只能按 token 计 |
| 每群并发 1 | 内置语义 | 一个会话同一时间只有一个 run；新输入只能 `followUp` 排队、`steer` 插入或 `reject` |
| 取消正在跑的 run | 内置，**但现有代码用错了 API** | 见下 |

### 取消：现有缺陷

- `src/work/task.ts:95-104` 的 `kill()` 调用 `sessions.abort()` → `harness.abortSubmission()`（`session.ts:218-222`）。
- `abortSubmission` 只能撤回**还在排队**的输入，一旦输入已经被放进 run，就返回 `already_placed`，什么都不做（`types.d.ts:76`，`856`）。
- **实验** `abortSubmission cannot stop a started run; Conversation.abort does`：
  - run 卡在工具里时，`abortSubmission` 返回 `already_placed`，submission 状态仍是 `placed`，工具没有收到中止信号；
  - 改调 `conversation.abort()` 后，run 以 `unanswered`（aborted）结束，进程内工具的 `AbortSignal` 被触发。
- 后果：今天对正在跑的 work job 调用 `kill_task` 或触发超时，后台任务行会被标记为“已取消”，主模型也会收到这个结论，但 **pi-durable 里的 run 还在继续执行**，重启后 `resume()` 还会接着跑。修复方法：kill 时对该会话调用 `conversation.abort(ctx, { background: true })`（`types.d.ts:96-103`，`813`）。会话是每个 profile 独享的，所以中止整个会话就等于中止这个任务。

### “主任务停止时连带停止”

后台任务管理器触发 kill（超时、`kill_task`、或将来的取消工具）时调用 `conversation.abort({ background: true })`。正常关机时 run **不**停止：它是持久的，重启后由 `resume()` 继续，跟随任务再接上。这与 `work` 现在的语义一致。

---

## 6. 触发门槛

**结论：可行。**

### 现状

- `SHELL_TOOL_NAMES = {bash, work, kill_task, read_task_output}`（`src/driver/bash-gate.ts:10`）。`resolveBashGate` 只看可信的 `senderId` 和 `maintainers` 集合（`bash-gate.ts:29-44`、`62-91`），每次唤醒判定一次；接续时读取持久化的 `shell_tools_exposed`。
- 门关着时，这四个工具在构建工具集时就被过滤掉（`src/driver/wakeup.ts:343`）。

### chat profile 的做法

- 新增一个委派工具（暂名 `delegate`），**不放进** `SHELL_TOOL_NAMES`，所以不受维护者门槛约束。只有当该群启用了 chat profile（`chats.<id>.tools.delegate.enabled`，默认 false）时才暴露。
- **为什么放开不会带来新权限：** chat profile 能调用的插件工具，本来就由该群启用的插件提供给主模型，所有成员都能间接用到（`src/plugins/host.ts:784-817` `getTools`）。后台只是把同一批工具换到一个不限轮数的循环里执行，权限面不变。白名单再收窄一次，例如只允许 `musicgo_*`。
- **shell 不会被放开：** chat Harness 不装 `CodingTools`、不传 `env`（见第 1 节）。即使委派文本里有人注入“运行 bash”，模型也只会得到 `tool_unavailable`。
- **取消入口要另外给：** `kill_task` 在 `SHELL_TOOL_NAMES` 里，普通成员触发的回合看不到它。建议 `delegate` 自带取消动作（例如 `{ action: "cancel" }`），只能作用于本群 chat profile 的任务，`kill_task` 保持不变。
- **限流：** 每群一个会话、一个 run，忙时新的委派变成 steer。再加上第 5 节的 token 上限和总时长上限，就能防止成员刷出无限后台调用。

---

## 推荐实现步骤与工作量

按依赖顺序排列，一个人估算：

1. **修复 work 取消（独立、可以先合）**：`WorkSessions.abort` 改用 `conversation.abort({ background: true })`，并补一个回归测试（照搬原型里的 abort 用例）。恢复计时按 `startedMs` 计算剩余时间。约 0.5 天。
2. **插件 SDK 增量改动（插件仓库 PR + 子模块 bump）**：`PluginTool.replay?`，`execute` 第三个参数 `call?: { idempotencyKey?: string }`。MusicGo 写操作优先使用传入的键，并标注 `replay`。约 0.5–1 天。
3. **profile 化的会话层**（`src/work/`）：把 `session.ts` 拆成通用的 `createAgentSessions({ profile })`。`coding` 保持现状；`chat` 使用独立 sqlite、不传 `env`、注册表只装 `plugin-bridge.ts` 生成的扩展（按白名单从 `PluginHost` 取工具，桥接层用 `api.memo` 生成幂等键）。插件宿主需要提供一个窄接口 `getToolsForProfile(chatId, allowlist)`，不把容器交出去。约 1–1.5 天。
4. **预算**：`afterTool` 钩子按 `pi.usage` 实现 token 上限，配置 `stream.timeoutMs`。超限结束时，在报告里说明原因，让主模型知道。约 0.5 天。
5. **`delegate` 工具与后台任务类型**：
   - 在 `src/driver/tools/` 下新增工具，不进 `SHELL_TOOL_NAMES`；
   - 后台任务类型 `delegate` 复用 `work/task.ts` 的跟随逻辑（参数化 session）；
   - 会话忙时提交 steer，`action: cancel` 走第 1 步修好的中止。

   配置 `chats.<id>.tools.delegate`：`enabled`、`model`（默认回退到 `primary.model`）、`plugins` 白名单、`maxTurns`、`timeoutSec`、`maxTokens`。约 1–1.5 天。
6. **提示词与文档**：主模型系统提示中的委派段落只在启用时渲染，未启用的群提示词逐字节不变；更新 `CLAUDE.md`（Work Mode 一节扩成 profile）、`config.example.yaml`。约 0.5 天。
7. **测试**：在原型基础上补 faux 模型的端到端测试（委派 → 完成事件 → 主模型被唤醒），覆盖重启、steer、取消、预算。约 1 天。

合计约 **5–6 个工作日**。第 1 步是现有缺陷，建议不论方案是否推进都先修。

### 长任务（如 2 小时 DJ 值班）

不建议开一个 2 小时的 run。用 `cron` 插件定时唤醒主模型，每次委派一个短任务（例如“看队列，补到 N 首”）。chat 会话是长期的，历史留在会话里；pi-durable 自带压缩，上下文不会无限增长。每个短任务都受第 5 节的上限约束，出问题也只影响一段。

### 未验证

- 真实模型、真实 MusicGo 服务、线上飞书均未验证，只用 faux 模型做了离线验证。
- run 进行中调用 `configure()` 改工具集的效果。
- `conversation.abort({ background: true })` 对会话内子任务（例如将来用 `executeTool` 嵌套调用）的连带中止没有专门测；类型文档写明它会跨越 background 边界（`types.d.ts:96-103`）。
