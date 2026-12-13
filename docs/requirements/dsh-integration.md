# 方案：把讨论 / 任务 / Roadmap 抽成组件，接入 DSH（D-103）

> 状态：**已定稿（2026-12-13，D-108）**：任务模型采用方案 A2；先做 M0，再做 M1，作为阶段 P-11。来源：D-103。用户 12-13 已定：接入方式以 DSH 原生插件为主，同时保留通用 MCP server；代码先在本仓库内拆成 monorepo 独立包，Flagship 自己先用；先写方案，定了再排阶段。任务模型要求「继续调研 DSH 的任务模型，给出详细设计后再决定」，就是本文的 §1 ~ §3。
>
> 调研对象是 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（master，2026-12-12 的提交）。下文 §1 ~ §8 的 DSH 结论都来自它的文档与源码，路径写在括号里；在真实 DSH（`0.3.0-rc.1`）里的验证结果见 **§9**（TK-504）。

## 0. 一句话结论

- DSH 的 Team 任务板是**一棵 subagent 树内部的执行清单**：随根会话的日志存活，成员共用同一个检出目录，没有优先级、review、合并、跨会话。
- Flagship 的任务是**项目级的工作单元**：跨会话持久，带优先级 / 级别 / 依赖 / 挂起 / 关联讨论 / 阶段，走 review → 合并的流程。
- 两者不在同一层。**建议采用方案 A2「分层：项目任务在上，Team 任务是它的执行明细；向上镜像为主，向下只在派发时播种」**，不做完整的双向同步（§3）。

## 1. DSH 的任务模型（源码级）

### 1.1 有哪几种「任务」

| 实体 | 作用域 | 存在哪里 | 用途 |
|---|---|---|---|
| **Team 共享任务**（`packages/team/agent-team`） | 一棵 subagent 树，以根会话为 Team（`TeamId` = 根 `SessionId`） | 根会话（Lead）的事件日志，`team/task` 事件，每条是完整快照 | 成员之间分工、依赖、认领 |
| todo（`docs/subsystems/todo.md`） | 单个 agent 会话 | 会话日志 | agent 自己的待办清单，每次整表替换 |
| goal（`docs/subsystems/goal.md`） | 单个会话 | 会话日志 | 一个目标，active / paused / blocked / complete |
| schedule、jobs | 宿主 / 会话 | — | 定时规则、后台进程，与任务无关 |
| workspace（`docs/subsystems/workspace.md`） | **跨会话**：一个工作目录 + 有序的会话清单 | `storageDomain`（KV 存储） | 「项目」的最接近对应物；**它本身没有任务** |

### 1.2 Team 任务的数据结构与状态机

```ts
// packages/team/agent-team/src/types.ts
interface TeamTaskSnapshot {
  id: TeamTaskId            // task-<n>，Team 内自增
  revision: number          // CAS 版本，每次修改 +1
  subject: string
  description: string
  status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  ownerId?: SessionId       // 负责人会话
  ownerName?: string        // 分配时记下的 agent 路径名，如 reviewer/checker
  blockedBy: TeamTaskId[]   // 依赖，必须无环、指向未删除任务
  writeScopes: string[]     // 提示性的路径前缀，不是锁
}
// 视图另加：ready（依赖都完成且 pending）、writeScopeWarnings（与进行中任务的写入范围重叠）
```

动作（`UpdateTeamTaskRequest.action`）：`claim`、`release`、`edit`、`set_dependencies`、`complete`、`reopen`、`reassign`、`delete`。每次修改都必须带 `expectedRevision`，过期则报 `TEAM_TASK_STALE_REVISION`。

```mermaid
stateDiagram-v2
    [*] --> pending: create（任何成员）
    pending --> in_progress: claim（依赖全完成才可）/ reassign（仅根）
    in_progress --> pending: release
    in_progress --> completed: complete（负责人或根）
    completed --> pending: reopen
    pending --> deleted: delete（墓碑，保留在日志里）
    in_progress --> deleted: delete
```

### 1.3 权限、生命周期与限制

- **身份就是 subagent 树**：Team 不另设成员表。只有根（Lead）能 `reassign`；其他成员只能自己认领就绪任务；修改者必须是负责人或根。
- **每个服务方法都要求一个「活着的调用方 Agent」**（`ctx.agentTeams.createTask(caller: Agent, …)`）。根会话冷着（未加载）时，要先恢复会话才能写任务。
- **Team 模式默认关闭**，由用户在根会话菜单里打开（`team/mode` 事件）；关闭后工具和提示词消失，任务保留。
- **任务变化不会唤醒任何 agent**：认领、完成都不结束 `wait_agent`，也不启动空闲成员；需要别人动手时要显式 `send_message`。
- **不会自动释放负责人**：成员掉线、中断、进程退出都不释放（`README` 已知限制）。
- **单进程、共用检出目录**：没有 worktree 隔离、没有合并、没有文件锁；`writeScopes` 只是提示。
- 上限 `maxTasks` 默认 256（不算已删除的）。
- 界面：Lead 会话的 `agentTeam` 投影，向浏览器推送全量任务列表；Web 面板**只读**。

### 1.4 插件能拿到什么（决定集成方式）

| 能力 | 接口 | 对我们的意义 |
|---|---|---|
| 监听所有会话的已提交事件 | `session/event`（emit） | 可以**读**到任意会话树里的 `team/task` 快照，做镜像 |
| 读写 Team 任务 | `ctx.agentTeams.createTask / updateTask / listTasks`，调用方传 Lead 的 `Agent`（`ctx.agents.get(rootId)`） | 可以**写**，但要 Lead 在线，并遵守 CAS |
| 项目级持久存储 | `ctx.storageDomain`（领域 KV，json / sqlite 后端）+ `domain/changed` 事件 | 讨论 / 任务 / 阶段的存放处；**只在进程内**推送变更 |
| 项目锚点 | `ctx.workspaceRegistry`：workspace = 目录 + 会话清单 | 一个 workspace 对应一个 Flagship 项目 |
| 会话活动 / 归档 | `workspace/session-activity`（waterfall） | 可以报告「这个会话在执行 TK-n」，归档时提示 |
| 接管结构化提问 | `user-questions/request`（waterfall，answerer 可认领请求） | 可以把 `ask_user_question` 转成讨论里的提问评论；timed 模式下用户迟到的回答会补进会话 |
| 给模型加工具 / 提示词 | `AgentToolRegistry`、system prompt 段（如 `team:policy`） | 提供 `discussion_*` / `task_*` / `phase_*` 工具 |
| 界面 | 右侧栏 tab 类型（`ctx.sidebarRightTabs.register` + `sidebar.right.pane.tab` slot）、`ctx.sidebarRight.openTab(kind)` | 放「讨论 / 看板 / Roadmap」三个 tab；右侧栏按会话停靠，tab 里显示该会话所属 workspace 的内容 |

## 2. Flagship 的任务模型（对照）

| 维度 | Flagship 任务 | DSH Team 任务 |
|---|---|---|
| 作用域 | 项目（跨会话、跨天） | 一棵会话树 |
| 存储 | 项目数据目录（`src/main/store/boardStore.ts`） | Lead 会话日志 |
| 状态 | todo / in_progress / review / rejected / merged / released / done / cancelled / blocked | pending / in_progress / completed / deleted |
| 负责人 | worker 会话，由 app 按级别和档位派单 | 子 agent 自己认领；只有根能指派 |
| 优先级 / 难度 | P0–P2、level 1–5 | 无 |
| 依赖 | dependsOn（满足才派单） | blockedBy（满足才可认领） |
| 挂起 / 定时 | blocked（等讨论 / 等原因）、notBefore、执行时段 | 无（只有 goal 级的 blocked） |
| 关联 | 讨论双向关联、所属阶段、进展记录、用户留言 | 无 |
| 完成语义 | 走 review：合并检查通过才 merged | complete 即完成，无审核 |
| 代码隔离 | 每个 worker 一个 worktree + 任务分支 | 共用检出目录 |
| 并发控制 | app 串行写 | revision CAS |

结论：Team 任务对应的是 Flagship「一个 worker 在一个任务内部的分步计划」，而不是 Flagship 的任务本身。

## 3. 任务层怎么关系：三种方案的详细设计

### 方案 A2（建议）：分层，向上镜像为主，向下只在派发时播种

```mermaid
flowchart TB
    subgraph WS[DSH workspace = Flagship 项目]
      PT[项目任务 TK-n<br/>存 storageDomain]
      D[讨论 D-n]
      PH[阶段 P-n]
    end
    subgraph S1[执行会话树（Lead + subagents）]
      TT1[task-1] --> TT2[task-2]
      TT3[task-3]
    end
    PT -- "派发：建 / 恢复会话，首条消息带任务正文；<br/>Team 模式开着时可选：以 Lead 身份播种 task-1..n" --> S1
    S1 -- "session/event 里的 team/task 快照 → 镜像为 TK-n 的执行明细（只读）+ 进展记录" --> PT
    D <-- 关联 --> PT
    PT --> PH
```

- **绑定**：项目任务多一个字段 `executor: { sessionId }`（执行它的根会话）。一个项目任务 ↔ 一个执行会话树；一个会话树同一时间只执行一个项目任务。
- **向下（派发）**：
  1. 用户在看板点「派发」或 agent 调 `task_dispatch`：通过会话控制器在该 workspace 下新建或恢复会话，首条消息写入任务正文、验收条件、关联讨论的结论。
  2. Team 模式开着且任务正文里有拆分时，可选地以 Lead 身份调 `ctx.agentTeams.createTask` 播种初始 Team 任务；之后 Team 任务由会话内的 agent 自己维护，**我们不再写**。
- **向上（镜像）**：
  1. 插件监听 `session/event`，遇到执行会话树的 `team/task` 事件，就把快照写成项目任务的 `execution` 明细（id、标题、状态、负责人、依赖），在看板的任务详情里显示为一张只读子清单。
  2. Team 任务状态变化记一条进展记录（如「task-3 已完成（reviewer）」），不刷屏：同一分钟合并为一条。
  3. 会话停止 / 归档时，通过 `workspace/session-activity` 把「正在执行 TK-n」报告出来，避免误归档。
- **项目任务的状态仍由我们管**：执行会话可以调 `task_request_review`，把任务从 in_progress 推到 review。第一期 review = 用户在看板确认（DSH 没有合并语义，见 §6）。Team 任务全部 completed **不会**自动把项目任务标完成。
- **冲突**：我们从不改 Team 任务（播种除外），所以没有双写冲突；播种走 CAS，失败只记日志。
- **代价**：用户在 DSH 界面里改 Team 任务（目前不能改，Web 只读）或 agent 删任务，镜像跟着变；镜像是派生数据，可以随时从会话日志重建。

### 方案 A1：完整双向同步

在 A2 的基础上，看板也能编辑 Team 任务（改标题、依赖、指派），以 Lead 身份调 `updateTask`。

- 需要处理：Lead 冷着要先恢复会话（会拉起模型进程、占额度）；CAS 冲突要重读重试；`reassign` 只能指派给树内在线的后代；我们的优先级 / 级别 / 挂起在 Team 侧无处安放，只能丢掉或塞进 description。
- **不建议**：编辑执行明细是执行会话自己的事，人从外部插手收益小、复杂度高。真有需要时，人可以在讨论里说，或给执行会话发消息。

### 方案 B：不对接

只提供讨论 + Roadmap + 我们自己的项目任务，完全不看 Team 任务。

- 最简单；但模型会同时看到两套任务工具（`team_task_*` 和我们的 `task_*`），需要在提示词里讲清楚「项目任务用 task_*，会话内分工用 team_task_*」。看板也看不到执行进度。

### 方案 C：替代

在 profile 里卸掉 `dsh-tool-agent-team`，只用我们的任务模型。

- 和 DSH 官方及社区插件（如 DSH-taskboard）的生态冲突，用户要改 profile；Team 的 CAS、无环校验要自己重写。**不建议。**

### 对比

| | A2 分层（建议） | A1 双向 | B 不对接 | C 替代 |
|---|---|---|---|---|
| 实现量 | 中 | 大 | 小 | 大 |
| 看得到执行进度 | ✅ | ✅ | ❌ | ✅ |
| 与官方 / 社区共存 | ✅ | ✅ | ✅ | ❌ |
| 双写冲突 | 几乎没有 | 要处理 | 无 | 无 |
| 依赖 Lead 在线 | 只在播种时 | 每次编辑 | 否 | 否 |

## 4. 组件边界（本仓库 monorepo）

```mermaid
flowchart LR
    core["@flagship/board-core<br/>类型 · 状态机 · 校验 · 规则<br/>（纯 TS，无 IO）"]
    store["StoragePort 接口"]
    fs["文件存储适配<br/>（Flagship 现有数据目录）"]
    kv["storageDomain 适配<br/>（DSH）"]
    mcp["@flagship/board-mcp<br/>通用 MCP server"]
    dsh["@flagship/dsh-plugin<br/>host：服务 · 工具 · 事件<br/>client：三个侧栏 tab"]
    app["Flagship app（src/main）"]
    core --> store
    store --> fs
    store --> kv
    app --> core
    app --> fs
    mcp --> core
    mcp --> fs
    dsh --> core
    dsh --> kv
```

| 包 | 内容 | 来源 |
|---|---|---|
| `packages/board-core` | 讨论 / 任务 / 阶段的类型、状态迁移规则（含结论段校验、挂起自动解除、依赖成环检查、quick 讨论升级等）、纯函数；定义 `StoragePort` | 从 `src/main/store/boardStore.ts`、`src/main/project/discussionTaskSync.ts` 等处抽出 |
| `packages/board-mcp` | 通用 MCP server：同一套 `discussion_*` / `task_*` / `phase_*` 工具，存储用文件适配；给 Claude Code plugin 等其他宿主用 | 从 `src/main/mcp` 里与看板相关的部分抽出 |
| `packages/dsh-plugin` | DSH 原生插件（Cordis）：host 侧注册服务、工具、提示词段、事件监听（`session/event`、`user-questions/request`、`workspace/session-activity`）；client 侧注册讨论 / 看板 / Roadmap 三个右侧栏 tab | 新写 |

**第 0 步**：仓库改为 yarn workspaces，app 仍在根目录，先只抽 `board-core`，Flagship 的主进程改为依赖它，行为不变（现有单测全过）。这一步本身就有价值：看板规则集中到一处，便于测试。

## 5. 工具接口（DSH 插件与 MCP server 共用）

沿用 Flagship 现有 MCP 工具的名字与语义，去掉 Flagship 专属的部分（派单档位、worker、合并检查、发布）：

| 组 | 工具 | 说明 |
|---|---|---|
| 讨论 | `discussion_create / get / list / reply / update_topic / subscribe` | 结论段、quick（确认 / 讨论 / 文档三类）、提问表单与 Flagship 一致 |
| 任务 | `task_create / get / list / update / comment` | 状态：todo / in_progress / review / done / cancelled / blocked（无 merged / released，见 §6）；保留 priority、level、dependsOn、discussions、phase、waitFor、notBefore |
| 任务（DSH 专有） | `task_dispatch`（建 / 恢复执行会话）、`task_request_review` | A2 的派发与提交审核 |
| 阶段 | `phase_create / get / list / update` | 退出标准、自动进入下一阶段 |
| 提问 | 不新增工具：接管 `ask_user_question`（`user-questions/request` answerer），提问进入当前任务关联的讨论；用户在讨论里回答后，按 DSH 的 timed / 迟到回复机制送回会话 | |

提示词段 `flagship:policy`：讲清楚「项目任务用 task_*，会话内分工用 team_task_*；需要用户决定的事先找相关讨论」。

## 6. 不在第一期的东西

- **review → merged 的合并流程**：DSH 成员共用检出目录，没有任务分支和合并检查。DSH 有 `worktrees` 子系统，以后可以评估「每个执行会话一个 worktree + 合并检查」，第一期 review 只是用户确认。
- **派单规则**（级别 × 档位、运行模式）、**资源与独占锁**、**跨项目**：都依赖 Flagship 的会话编排，第一期不搬。
- **跨进程推送**：`domain/changed` 只在进程内，MCP server 与 DSH 插件同时写同一份数据要另行设计；第一期两者各用各的存储。

## 7. 里程碑草案（方案定了再排阶段）

| 里程碑 | 内容 | 验收 |
|---|---|---|
| M0 | monorepo + 抽出 `board-core`，Flagship 改用它 | 行为不变，单测 / e2e 通过 |
| M1 | DSH 插件：讨论（含接管 `ask_user_question`）+ 讨论 tab | 在真实 DSH 里建讨论、提问、回答、定论 |
| M2 | 项目任务 + 看板 tab + A2 的镜像与派发 | Team 任务的变化出现在 TK-n 的执行明细里 |
| M3 | 阶段 / Roadmap tab；`board-mcp` 发布 | Claude Code plugin 能用同一套工具 |

## 8. 风险

- DSH 处于开发者预览阶段（`v0.2.1-rc.*` 的升级指南很多），Cordis API 会变：插件要锁定 DSH 版本，并跟随升级。
- §1 ~ §8 的结论来自文档与源码阅读；TK-504 已在本机隔离安装 DSH，用最小插件逐项验证，结果与要注意的差异见 §9。
- `session/event` 监听所有会话的全部事件，要只处理 `team/task` 并尽快返回，避免拖慢宿主。

## 9. 预研结果（TK-504，2026-12-13）

在本机隔离目录里安装 DSH，跑通了一个最小插件，逐项验证了 §1.4 的接口。安装步骤、patch 与插件全文见附录 [dsh-spike.md](dsh-spike.md)。

**环境**：`@deepseek-ai/dsh@0.3.0-rc.1`（npm，2026-12-12 发布，与 §1 调研的 master 同期），node 24.22.2，只验证了 Web 版（`dsh --profile web`）。`DSH_HOME` / `HOME` 都指向临时目录，没有读写用户自己的 DSH 配置。插件里写了一个**脚本化假模型**（`LlmAdapter`，按用户消息产生文本或工具调用），不需要 API key 就能驱动会话；M1 的自动化测试可以沿用这个做法。

**总体结论：§1.4 列的接口都能用，不推翻 §3 的方案 A2。** 有三处与原先的设想不同，M1 必须照此实现（下表标 ⚠）：

1. host 侧接管提问必须**前置注册**，否则会被浏览器的提问卡片抢先认领；
2. Web profile 默认用的是**阻塞版**提问工具，timed 模式与「迟到回复」要在 agent preset 里打开；
3. 外部插件**没法自己定义 `@Remote` 方法**（要靠 DSH 仓库内未发布的生成器），tab 与 host 之间的通道要另选。

### 9.1 逐项结果

| 接口 | 结果 | 实际行为 |
|---|---|---|
| 隔离安装 | 已验证，⚠ 有一处要补 | `DSH_HOME` 决定 profile、存储、会话日志的位置。但**默认 workspace 的目录取自系统 Documents 目录**（macOS 走系统 API，不看 `HOME`），首次打开会在那里建 `deepseek-harness/default-workspace`。隔离时必须配 `workspace-controller.documentsDirectory`。 |
| 加载本地插件 | 已验证 | `--patch` 叠一层 `insert`，`name` 写入口文件的绝对路径（写包目录会报 `ERR_UNSUPPORTED_DIR_IMPORT`）。浏览器端靠 `package.json` 的 `dsh.client` 声明和 `./client` 导出加载。 |
| `session/event` | 已验证 | 根上下文上的一个监听器能收到**所有会话**的已提交事件，包括别的会话树。`team/task` 的 `data` 是 `{ version: 2, teamId, task: TeamTaskSnapshot }`：**快照外面多包了一层**，不是直接的快照。另有 `team/mode`（`{ enabled }`）事件。 |
| `ctx.agents.get(rootId)` + `ctx.agentTeams.createTask` | 已验证 | 以 Lead 的 `Agent` 调用 `createTask` / `updateTask`（claim、complete 时要带 `expectedRevision`），每次修改都对应一条 `team/task` 事件。Lead 认领后 `ownerName` 是 `lead`。**插件可以自己调 `agentTeams.setEnabled(lead, true)` 打开 Team 模式**，不一定要用户在菜单里开。 |
| Lead 冷着 | 已验证 | 重启后 `ctx.agents.get(id)` 返回 `undefined`。`ctx.sessionController.resolveAgent(id)` 会恢复会话并返回 `{ agent }`，之后就能建任务，任务编号接着日志里已有的往下排（task-3），Team 模式也保留着。 |
| `user-questions/request` 接管 | ⚠ 与文档有出入 | ① **必须 `ctx.on('user-questions/request', fn, { prepend: true })`**。按默认顺序注册的话，Web 的 Client 转发监听器排在前面，直接认领请求并显示浏览器卡片，host 侧的监听器根本收不到。② 前置注册后，host 侧认领成功，浏览器不再显示卡片。③ 认领后过了一段时间才 `resolve(answer)`，答案能正常作为工具结果送回会话。 |
| timed 模式 / 迟到回复 | ⚠ 默认关闭，打开后已验证 | Web profile 默认装的是 legacy 版 `ask_user_question`：没有 `timeout` 参数，请求不带 `wait`，会一直阻塞。timed 模式要给 `tool-ask-user` 配 `mode: timed`。它嵌在 agent preset（`preset-standard` 等）的 `config.plugins` 里，patch 只能把整块 preset 配置换掉。打开后的行为：请求带 `wait: { callId, timed: true }`；host 侧 answerer 不占用等待，所以计时照常走，超时后 `request.signal` 中止（`ASK_TIMED_OUT`），工具返回 pending，本轮结束。之后调 `ctx.userQuestions.answer(agent, callId, answer)` 返回 `true`，会话**开一个新回合**，用户消息的 source 是 `user-question-reply`，浏览器里显示为对该提问的回答。窗口内作答后，`request.signal` 在清理时也会中止，answerer 要忽略已作答之后的中止。 |
| `ctx.storageDomain` + `domain/changed` | 已验证 | `defineDomain` / `domainTable` 用 zod 4 定义 schema（名字只能用小写字母、数字、下划线），`open()` 后 `put` / `update` / `entries` 都正常，每次写入后在进程内发出 `domain/changed`（`{ domain, table, key, operation, value }`）。`KvTable` 没有 `values()`，只有 `get` / `entries` / `keys` / `size`。 |
| `ctx.workspaceRegistry` | 已验证 | `list()` 返回 `{ host, id, record }`，`record` 里有 `path`、`title`、`sessionIds`。没有「按会话查 workspace」的接口，要遍历 `record.sessionIds` 自己找。 |
| 右侧栏 tab 类型 | 已验证 | `ctx.sidebarRightTabs.register({ id, kind, guide: [...] })`，再在 `sidebar.right.pane.tab` slot 上注册 body。`slots.register` 的 `inject: (sessionId) => props` 能拿到 tab 所在的会话。tab 出现在右侧栏「+」的 guide 页，打开后显示插件的数据（会话、workspace、notes、镜像）。浏览器端包要按 DSH 的 lazy-CJS 格式手写（外部插件没有 DSH 的构建预设）。用到的 Remote 命名空间要在 `inject` 里单独列出（如 `remote.commands`），只列 `remote` 不够。 |
| 模型工具 + system prompt 段 | 已验证 | `ctx.tools.register(defineTool(...))` 注册后，工具出现在模型请求的工具列表里，模型调用时执行；`ctx.systemPrompt.section({ name: 'flagship:policy', … })` 的文本出现在请求的 system 消息里。 |
| tab 里的交互回传进会话 | 已验证，⚠ 通道另选 | 想用插件自己的 host 侧 `@Remote` 方法，但 strict Remote 要靠 DSH 仓库里的 typert 生成器产出 `typert.remote-client.*`，这个生成器**没有发布到 npm**；只靠源码启动的 SRC 回退，浏览器端也拒绝挂载。本次改为：host 侧用 `ctx.commands.register` 注册 `/spike` 命令，tab 调内置的 `ctx.remote.commands.execute(sessionId, line, [])`，命令的 handler 拿到目标会话的 `Agent`。代价是**每次调用都会在会话记录里留下一条 `command/run`，对话里显示为一行命令**。 |
| `followup` / `steer` / `inject` | 已验证 | 会话空闲时调 `followup`：立刻开新回合。会话运行中调 `steer`：**不打断当前这一步**，在下一个 step 边界被消费，仍在同一回合里。会话空闲时调 `inject`：不唤醒会话，内容在下一个回合开头、用户消息之前送给模型。目标会话冷着时，先 `sessionController.resolveAgent()` 恢复，然后照常投递。 |
| DSH Desktop | 未能验证 | `dsh --profile desktop …` 报 `profile "desktop" is managed exclusively by the Electron application`，要装 Desktop 应用才能用，而它会用自己的数据目录，在隔离环境里跑不起来。Desktop 是 Web 外面的一层 Electron 壳，浏览器端插件走的是同一套 client-modules，**预期同样能显示自定义 tab，但没有实测**。 |

### 9.2 对 M1（TK-505）的影响

- **提问接管**：answerer 前置注册；把 timed 模式写进插件的 bundle patch（覆盖各个 agent preset 里 `tool-ask-user` 的配置），否则拿不到 `callId`，也就没法做迟到回复。用户在讨论里回答时：等待窗口内的直接 `resolve`，窗口外的调 `userQuestions.answer`。
- **tab ↔ host 通道**：需要 architect 选定，候选有三个：
  1. 本次用的 command 通道：最简单，但会污染会话记录；
  2. 插件自己在 `ctx.webServer.register` 上注册 HTTP 路由：不进会话记录，要自己处理鉴权（本次没验证）；
  3. 内置的 `session/prompt` Remote（`queue` / `steer`）：只能送消息进会话，读写插件数据还得靠前两种（本次没验证）。
  如果要用正式的 `@Remote`，就得把插件放进 DSH 仓库构建，或者等官方发布生成器。
- **镜像**：解析 `team/task` 时取 `data.task`。
- **版本**：DSH 仍处于 rc 阶段，preset 结构、默认工具都在变，插件要锁定 DSH 版本（§8 第一条已列）。

## 10. M1 实现说明（TK-505，2026-12-13）

代码在 `packages/dsh-plugin`（安装、配置、限制见包内 [README](../../packages/dsh-plugin/README.md)）。按 §9 的实测行为实现，在 TK-504 的隔离 DSH 环境（Web profile，脚本化假模型）里端到端走通：

1. 建讨论；
2. agent 调 `ask_user_question`；
3. 提问出现在讨论 tab；
4. 作答，答案作为工具结果回到会话；
5. 超时后作答，答案作为迟到回复开一个新回合；
6. 在原生卡片里作答，讨论里同步记一条；
7. 定论，订阅者收到通知。

```mermaid
sequenceDiagram
    participant M as 会话（模型）
    participant H as host 插件
    participant S as 存储域 flagship_board
    participant T as 讨论 tab
    M->>H: ask_user_question（user-questions/request，prepend）
    H->>S: 选讨论 → 追加提问评论，登记 callId
    S-->>T: domain/changed → SSE → 刷新
    T->>H: POST /flagship-board/api/answer
    H->>S: 写用户答复（answer 注释）
    alt 等待窗口内
        H-->>M: resolve(answer)，作为工具结果
    else 已超时（pending）
        H-->>M: userQuestions.answer → 新回合
    end
```

### 10.1 结构

| 模块 | 内容 |
|---|---|
| `storage.ts` | board-core `StoragePort` 的存储域实现：一个存储域、多张表，key = `<workspaceId>/<id>`，每个 workspace 一份数据；通过 board-core 的 `checkStorageContract` |
| `board.ts` | 一个 workspace 的讨论操作（新建 / 回复 / 改主题 / 订阅 / 作答 / 用户定论），规则全部调 board-core（结论段校验、关闭原因、quick 自动升级、回复后状态） |
| `tools.ts` / `params.ts` | 六个 `discussion_*` 工具的参数 schema（DSH `defineTool` 写法）与参数校验，执行体是纯函数 |
| `questions.ts` | 接管 `ask_user_question`：选讨论、题目 ↔ 表单映射、窗口内 resolve / 迟到回复、原生作答同步 |
| `api.ts` | tab 的 HTTP 路由逻辑：workspace / session 归属核对、同源校验 |
| `host/index.ts` | DSH 接线：存储域、工具与提示词段、answerer（prepend）、`session/event`、`webServer.register`、SSE |
| `client/` | 右侧栏 tab「讨论」（React，lazy-CJS 包装由 `scripts/build.mjs` 生成） |

### 10.2 与方案的偏离

| 方案原文 | 实际 | 原因 |
|---|---|---|
| §5「提问进入当前任务关联的讨论」 | 按顺序选：题目里提到的未收尾 `D-n` → 会话最近用讨论工具操作过的未收尾讨论 → 新建「确认」讨论 | M1 还没有项目任务（M2）；「最近操作过」由插件按会话记录（`focus` 表） |
| §5 quick「确认 / 讨论 / 文档三类」 | 只有「确认」与「讨论」 | 「文档」类来自绑定仓库文件，属于 Flagship 专属参数，按任务要求去掉；html 主题、附图同样去掉 |
| §4 host 侧「注册服务」，tab 走服务 | tab 走插件自己的 HTTP 路由 `/flagship-board/api/*`，变化用 SSE 推送 | §9：外部插件不能定义 `@Remote`；architect 在 TK-505 选定 HTTP 路由（鉴权 required，写操作 POST + JSON + 同源，带 workspaceId / sessionId 并核对归属） |
| §4 事件监听含 `workspace/session-activity` | 不用；会话 → workspace 遍历 `workspaceRegistry.list()` 的 `record.sessionIds` | 只需要按会话查 workspace，§9 已验证这种做法 |
| §9.2「把 timed 模式写进插件的 bundle patch」 | 插件不改 DSH 配置；README 写明怎样用 patch 打开 timed，不打开时退回阻塞版（只有窗口内作答能送回） | timed 配置嵌在 agent preset 的 `config.plugins` 里，只能整块替换 preset；插件替用户改 preset 会覆盖用户自己的 preset 配置，风险大于收益 |
| — | 新增：用户在讨论里回复、作答、定论、关闭后，给订阅者会话发一条 `[Flagship 讨论] …`（`followup`） | 对应 Flagship「订阅者收到讨论回复」的语义；已经直接收到答案的提问会话不重复通知 |

### 10.3 实测补充

- `webServer.register` 的 prefix 路由 `p` 匹配 `p` 与 `p/<任意>`，注册时不能带结尾的 `/`（写成 `/flagship-board/` 时只能匹配到它自己）。
- 浏览器端同源 `fetch` / `EventSource` 自动带上页面的鉴权；没有凭据的请求被拒（401），跨源的 POST 先被 DSH 自己的来源检查拦下（403）。
- 工具执行体抛出的 `Error` 原样作为工具错误返回给模型（例如没有结论段就定论）。
- 迟到回复与原生卡片作答都以 `user/message`（`source.kind = user-question-reply`）出现在 `session/event` 里，正文是 `answer_to_pending_question` 的 JSON。插件先把自己送回的提问标记为已送回，再调 `userQuestions.answer`，这样监听原生作答时不会重复记录。

## 结论

用户 2026-12-13 在 D-108 确认：
1. **任务模型采用方案 A2**：项目任务在上，DSH Team 任务是它的执行明细。向上只读镜像，向下只在派发时播种；不做完整双向同步，也不替代官方 Team 工具。
2. **第一个里程碑**：先做 M0（monorepo + 抽出 `board-core`，Flagship 自己先用），再做 M1（DSH 插件：讨论 + 接管 `ask_user_question`）。M2 / M3 等用户确认 M1 的体验后再排。
3. **验证环境**：在本机按官方文档安装 DSH，由 worker 在隔离目录里跑最小插件验证，不动用户自己的 DSH 配置。

落地：阶段 P-11「组件化与接入 DSH（M0 + M1）」：
- TK-503：M0；
- TK-504：M1 预研，结果写进本文 §9；
- TK-505：M1，依赖 TK-503 和 TK-504。
