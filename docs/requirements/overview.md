# Flagship 需求说明（总体）

> 本文档是 flagship 项目 `requirement` 讨论话题关联的主文档，会随需求讨论持续更新。
> MVP0 的具体设计见 `docs/superpowers/specs/2026-11-13-flagship-mvp0-design.md`。

## 1. 产品定位

Flagship 是一个**复杂任务开发驾驶舱**：一个桌面应用，为一个软件项目提供多 agent 协作的开发环境。用户通过一个统一入口与项目交互，背后由多个 Claude Code 会话分工完成需求讨论、任务拆解、编码与合并。

原型参考：`coord-team` 技能在 elm-workspace（feature/elm-query）上跑的协调者 + 多 worker 流程，以及它的本地看板（讨论话题、任务列表、决定）。Flagship 把这套流程产品化：从"一个协调者会话 + tmux + 网页看板"变成"一个桌面 app 管理的、角色清晰的会话集合"。

## 2. 平台

- 可编译为多个平台的桌面软件；首期仅支持 macOS。

## 3. 核心概念

### 3.1 项目（Project）

- app 可管理多个项目。
- 每个项目具备：
  - **主工作 git 仓库**（例：`~/projects/elm-workspace/elm-workspace`）；
  - **主工作分支**（例：`feature/elm-query`；不一定是仓库的 main 分支）；
  - **项目目标**（markdown）。
- 项目创建后，app 按用户配置创建和管理项目所需的 git worktree。
- 可选 **worktree 初始化命令**（`worktreeSetup`）：每次新建 worktree 后在其中执行，用于挂载嵌套子仓库等（如 elm-workspace 的 `./scripts/bootstrap.sh`，TK-40）。
- 可选 **release branch**（发布分支，TK-66）：在新项目表单 / 项目设置中选择；留空表示与主工作分支相同。设置后任务多出"待发布"阶段，右栏 Git 段显示主工作分支与它的差异；flagship 自身为 `main`，自动更新以它为准。
- 可选 **项目级附加提示词**（`extraPrompts`）：按通用 / worker / 角色追加项目专属约定，优先于内置通用规则，但不能覆盖 git 纪律中的禁止项（TK-44）。

### 3.1.1 agent 生命周期（2026-11-13 用户定，TK-46）

| 操作 | agent | 说明 |
|---|---|---|
| 关闭项目窗口 | **停止**该项目全部 agent | 有忙碌 agent 时确认：停止并关闭 / 取消 / 关闭窗口但保留 agent |
| 退出 app（Cmd+Q） | **停止**全部 agent | 有忙碌 agent 时汇总确认，选项同上 |
| 重启 Flagship、自动更新重启 | **不影响** | 恢复各窗口的位置、大小与项目 |
| app 崩溃 | 不影响 | 下次启动按窗口状态恢复并挂回 |

停止后再次打开项目，会话以保存的 sessionId 恢复上下文；worktree 与分支始终保留。
（这取代了 MVP0 设计中"app 退出不影响 agent"的反目标。）

### 3.2 组件

每个项目默认包含：

| 组件 | 形态 | 职责 |
|---|---|---|
| **triage** | Claude Code 会话（廉价模型，如 haiku） | 主入口背后的分诊者：接收用户在主入口的全部输入，判断后转发给合适的 agent |
| **watchdog** | 服务/会话 | 监视 worker 与基础设施，确保其正常工作，汇报工作状态 |
| **discussion list** | app 内服务 | "讨论话题"管理。组件遇到需要与人沟通确认的问题时在此创建话题；可订阅话题，话题更新时获得通知 |
| **task list** | app 内服务 | 待执行任务列表。组件按需创建任务；空闲 worker 从中挑选合适的任务执行。**每个 worker 做的每一件事都应在此有对应 task** |
| **workers** | Claude Code 会话 | 主要的任务执行 agent。项目可配置 worker 数量、每个 worker 的模型与职责。每个 worker 有自己的 git worktree，在其中调研、改代码。改代码时每个 task 建新分支，完成后请求 reviewer 合并回**主工作分支** |
| **worker manager** | Claude Code 会话 | 掌握 worker 的创建、删除、配置调整能力。triage 收到调整 worker 的指令时转发给它 |
| **reviewer** | Claude Code 会话 | worker 请求合并时，检查分支的实现质量，并检查实现是否与 discussion 中已敲定的策略相悖 |
| **task-manager** | Claude Code 会话（廉价模型，如 haiku） | 处理任务看板上的简单管理指令：调整优先级、改标题、取消任务、追加说明、查询并汇报任务状态；需要设计判断的转给 architect（TK-11） |

会话分为两组（TK-10）：

- **infra 组**：triage、reviewer、task-manager、worker manager 等基础设施会话。左栏默认折叠，折叠时仍显示异常标记。
- **worker 组**：architect 与 worker-N 等执行实质工作的会话。

### 3.2.1 任务与讨论状态（2026-11-16）

**任务**

| 状态 | 显示 | 说明 |
|---|---|---|
| todo | 待认领 | 由 task-manager 派单（TK-58） |
| in_progress | 执行中 | `task_claim` 即进入（TK-48） |
| review / rejected | 待合并 / 已打回 | 打回为中性样式（TK-59） |
| merged | 设置了 release branch 时显示"**待发布**"，否则显示"已完成" | 已合并到主工作分支 |
| released | 已完成 | 合并提交已进入 release branch，由 app 按 git 自动判定，agent 不能手动设置（TK-67） |
| done | 已完成 | 无分支任务（发布、导入等），从未进入 review（TK-35） |
| todo（已暂停） | 已暂停 | **释放**：in_progress / rejected → todo，必须附原因；保留分支与指定执行者，可设 `notBefore`（此前调度不派）；再次认领沿用原分支；不计入"同时多个进行中"（TK-88） |
| 执行时段（任务字段 `schedule`） | ⏰ 窗口 | **TK-103**：`schedule = {window: "HH:MM-HH:MM"（每天重复，可跨午夜）, tz?}`，仅 task-manager / architect 可设。窗口外不派单（todo 进入窗口时触发一次调度）；窗口结束时若仍是 in_progress，app 向负责人注入暂停通知（5 分钟内找安全停点、提交、`task_update(todo)` 释放），10 分钟后仍未释放则告警并通知用户（不强制终止）；review 状态不处理。界面：任务条目 / 详情 / 左栏任务号旁显示 ⏰ 窗口，窗口外的 todo 标灰色"等待执行时段" |
| cancelled | 已取消 | |

**讨论**：needs-user 等待回答 →（用户回复后自动）**answered 已回答** →（agent 确认无后续问题）settled 已定论；需要追问时回到 needs-user，会话之间继续讨论用 discussing（TK-71）。

**讨论归档**：已定论满 5 分钟的讨论在右栏自动折叠到"已归档"组（TK-78），D-1 也不例外（TK-90）；用户可以给讨论打 **Pin**，被 Pin 的讨论不归档并置顶（TK-91）。

### 3.2.2 协作约定

- **派单**由 task-manager 负责：用 MCP `worker_list()` 实时查询闲置 worker，按 taskFilter 匹配；architect 建任务后不直接派单（TK-58）。
- **协作对象实时查询**：提示词不内嵌团队名单，需要联系其他会话时先调用 `agent_list()`（TK-64）。名单变化不会让提示词版本落后；提示词因规则或配置变化落后时，会话在空闲时自动重启（TK-65）。
- 用户需要回答的问题一律走 `question_to_user` / 讨论，知会用 `message_to_user`（TK-30）。

### 3.2.3 成本面板（TK-72、TK-73，D-6）

独立于项目的窗口，按项目 / agent / 任务查看消耗（左栏 context 占用的上限：官方模型 opus / sonnet / haiku 默认 1M，第三方模型带 `[1m]` 才按 1M，否则 200k，可在设置中覆盖，TK-92），含每日消耗曲线（总计及各模块：triage、architect、worker、reviewer、task-manager）。金额按 API 等价价格估算（价格表可在设置中修改），只读取 transcript 中的 token 用量、模型与时间，不读消息正文、不上传数据。任务归集按执行时间窗口；infra 会话计入"调度开销"，architect 未归属到任务的部分计入"需求与架构"。

### 3.3 项目初始化时创建的实体

- **architect**：第一个 worker，关注架构决策与任务拆解；项目早期的需求讨论主要由它完成。
- **requirement**：第一个讨论话题，用于澄清项目主要需求，是贯穿整个项目周期的需求主讨论（界面上和其他讨论一样会归档，需要常驻时可 Pin）。它关联主工作分支中的一组需求文档；用户与 architect 讨论需求/架构时，architect 持续维护这些文档。

## 4. 界面

### 4.1 布局

- **左侧**：项目切换 + session 列表。
  - 最上端是**主交互入口**：外观与 session 界面类似，但严格来说不是一个终端会话——所有输入都转发给 triage，再由 triage 转发给工作会话；工作会话对 discussion list 的操作都在这里展示。
  - 下方是各 agent 会话（worker、triage、reviewer、worker manager 等），每个对应一个运行 Claude Code 的终端会话。会话按 worker 组 / infra 组分组显示，infra 组默认折叠。用户可随时查看任一会话的当前执行情况，也可直接在其中对话。
- **中间**：当前选中的会话（默认主入口）。
- **右侧**：discussion list / task list / worker list，以**三段可折叠堆叠**方式展示，可看到每项的状态（是否需要用户参与，需要参与的置顶）。点击某项，滑出详情面板。

### 4.2 内容格式

- 整个过程的官方语言是 **markdown**：讨论、任务书等都以 markdown 保存，展示时渲染。

## 5. 协作流程（目标形态）

1. 用户在主入口输入 → triage 分诊 → 转发给 architect / worker / worker manager 等。
2. architect 与用户讨论需求，维护 requirement 文档，拆解任务写入 task list。
3. 空闲 worker 认领任务，在自己的 worktree 中为任务建分支并实施。
4. worker 完成后请求合并；reviewer 检查质量与策略一致性，通过则合并入主工作分支，否则打回。
5. 任何组件遇到需要人确认的问题，在 discussion list 建话题；用户在主入口或详情面板回复，订阅者收到通知。
6. watchdog 持续巡检各会话与基础设施，异常时汇报。

## 6. 版本规划

- **MVP0**：能在 app 中创建 flagship 项目（即本项目自身），并用它驱动后续开发。闭环：与 architect 讨论需求 → 拆任务 → worker 实施 → 最简 reviewer 合并（无冲突直接合并，有冲突打回 worker）。详见 MVP0 设计文档。
- **后续**（待排序）：watchdog、worker manager、reviewer 质量/策略审查、多项目体验打磨、多平台。
- MVP0 之后的完善方向、优先级与待澄清问题见 [roadmap.md](roadmap.md)。
