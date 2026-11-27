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
- **禁止 EnterWorktree / ExitWorktree（TK-324）**：Claude Code 后台会话的系统提示要求改代码前先 `EnterWorktree` 隔离，但该工具固定在主仓库根目录（= reviewer 的集成目录）的 `.claude/worktrees/` 下建游离 worktree，会弄脏集成目录、卡住合并。所有 Flagship 拉起的会话（worker / architect / triage / reviewer / task-manager / Monitor）的 `--settings` 都带 `permissions.deny: ["EnterWorktree", "ExitWorktree"]`（实测 bypassPermissions 下 deny 生效，工具直接从会话工具列表移除，且与用户级 settings 取并集），公共提示词「git 纪律」同样明令禁止：Flagship 分配的 worktree 就是隔离。

### 3.1.1 agent 生命周期（2026-11-13 用户定，TK-46；2026-11-25 D-57 修订，TK-303）

| 操作 | agent | 说明 |
|---|---|---|
| 关闭项目窗口（关闭按钮 / ⌘W） | **不影响**，项目在**后台继续运行** | 不确认。只关窗口、解除窗口绑定；项目保持已启动：派单、scheduler、Monitor 脚本、消息注入、会话轮询与休眠照常（D-57） |
| 停止项目并关闭窗口（菜单「项目」/ ⚙ 菜单，⌥⌘W） | **停止**该项目全部 agent | 有忙碌 agent 时确认（停止并关闭 / 取消）；停止全部 agent、kill Monitor 脚本、停用项目，并关闭它的窗口 |
| 彻底关闭后台项目（总览 / 应用菜单 / Dock 菜单） | **停止**该项目全部 agent | 同上，用于没有窗口的后台项目 |
| 关闭项目（⚙ 菜单，保留窗口，TK-209） | **停止**该项目全部 agent | 窗口回到项目选择页 |
| 退出 app（Cmd+Q） | **停止**全部项目（含后台运行的）的 agent | 有忙碌 agent 时汇总确认（停止并退出 / 取消 / 退出但保留 agent 运行），后台项目标“后台运行中” |
| 重启 Flagship、自动更新重启 | **不影响** | 恢复各窗口的位置、大小与项目；后台运行的项目（`state.json` 的 `backgroundProjects`）仍以后台方式恢复，不为它开窗口 |
| 热更新（只改前端的发布，D-24） | **不影响** | 不重启 app，各窗口重新加载界面；判定与回退规则见 CLAUDE.md「热更新」 |
| app 崩溃 | 不影响 | 下次启动按窗口状态恢复并挂回 |

**后台运行的项目（D-57）**：已启动、但没有任何窗口打开它的项目。

- 呈现：左上角项目切换菜单（⌃数字）与 Dock 右键菜单、应用菜单「项目」里标“后台运行中”；新窗口的项目选择页单独列出。点击后在当前空窗口或新窗口**直接挂回**（不重新对账、不重启会话）。
- 总览窗口顶部醒目列出全部后台项目，以及后台还在跑的东西：在线会话（worker 用 W-n 标签，含忙碌 / 空闲 / 休眠）、运行中的 Monitor、启用的 scheduler（附下次触发时间）、执行中任务数；每个项目有「打开」与「彻底关闭」按钮。项目状态新增“后台运行”（与运行中 / 休眠 / 已关闭并列）。
- 最后一个项目窗口关闭、仍有后台项目时，自动打开（或聚焦）总览窗口；此时再关闭总览窗口等同 Cmd+Q（总是确认，列出后台项目与忙碌 agent），取消则保留总览。还有项目窗口开着时，关闭总览只关它自己。没有后台项目时，关闭最后一个窗口的行为同以前（macOS 留在 Dock）。
- **总览是过渡窗口（用户 2026-11-26 要求，TK-312）**：总览加载完成后，任一项目窗口获得焦点（用户点击项目窗口、⌃数字 / 菜单切换、从总览条目或项目标题跳转、新开项目窗口）即自动关闭总览。自动关闭是程序关闭，不触发上一条的 Cmd+Q 确认。加载完成前的焦点事件（例如从项目窗口按 ⇧⌘O 打开总览时）不关闭总览。焦点切到其他 app、系统对话框、成本面板等非项目窗口时不关闭。再次打开总览（⇧⌘O / 按钮 / 自动拉起）照旧。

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
- **Monitor 组**（TK-120）：监视型会话，见 3.2.5。
- **scheduler 组**（TK-111）：计划任务（不是会话），见 3.2.4。

所有会话（含 infra）都可在左栏 ⋯ / 右键菜单的"配置"中修改模型、Model Provider、context 上限（TK-108）。

**会话生命周期补充**：

- **任务边界重启**（TK-107）：配置或版本落后的 worker（含 architect）不在任务中途重启，等名下没有进行中的任务时再重启；待重启期间不派新任务。infra 会话仍是空闲即重启，但 reviewer 合并进行中不重启。
- **休眠与自动唤醒**（TK-125）：Claude Code 守护进程会回收空闲约 60 分钟的 bg 会话。app 把这种消失识别为 **dormant（休眠）**：左栏灰色显示，不算异常、不告警。有消息要投递、要派单、要提交合并请求、计划任务或 Monitor 要找它时，先用 `--resume` 唤醒再处理；唤醒失败才告警。限制：agent 之间直接 SendMessage 给休眠会话，app 无法拦截。
- **开始输入预唤醒**（TK-295）：主入口输入框、讨论回复框的草稿从空变为非空（含粘贴）时，renderer 通过 IPC `userTyping` 通知主进程，主进程预唤醒该项目休眠中的 triage / architect / task-manager（同项目 2 分钟内只触发一次；已运行、被临时禁用、额度限制中的会话不处理；失败只写日志）。时间线记一条「用户开始输入，预唤醒 …」，日志记录各会话唤醒到就绪的耗时。预唤醒的会话在启动 / 忙碌阶段不计入休眠判定的「有活」（预唤醒后 3 分钟内忽略其 starting / busy 状态），不延长空闲计时；用户一直不发送则按原规则重新休眠。
- **终端按需连接**（TK-116）：只为正在看或最近看过的会话保留 `claude attach`（设置 `terminalAttach { idleMin 默认 5, maxResident 默认 3 }`），省内存约 1.3GB。代价：没打开、也没被派活的空闲会话，登录失效要等下次投递或查看时才发现。

### 3.2.1 任务与讨论状态（2026-11-16）

**任务**

| 状态 | 显示 | 说明 |
|---|---|---|
| todo | 待认领 | 由 task-manager 派单（TK-58）。**已被 [dispatch.md](dispatch.md)（D-32）取代：改由 app 按规则派单** |
| in_progress | 执行中 | `task_claim` 即进入（TK-48） |
| review / rejected | 待合并 / 已打回 | 打回为中性样式（TK-59） |
| merged | 设置了 release branch 时显示"**待发布**"，否则显示"已完成" | 已合并到主工作分支 |
| released | 已完成 | 合并提交已进入 release branch，由 app 按 git 自动判定，agent 不能手动设置（TK-67） |
| done | 已完成 | 无分支任务（发布、导入等），从未进入 review（TK-35） |
| todo（已暂停） | 已暂停 | **释放**：in_progress / rejected → todo，必须附原因；保留分支，记原负责人（派单时优先派回，最多等 15 分钟），可设 `notBefore`（此前调度不派）；再次派单确认沿用原分支；不计入"同时多个进行中"（TK-88） |
| 执行时段（任务字段 `schedule`） | ⏰ 窗口 | **TK-103**：`schedule = {window: "HH:MM-HH:MM"（每天重复，可跨午夜）, tz?}`，仅 task-manager / architect 可设。窗口外不派单（todo 进入窗口时触发一次调度）；窗口结束时若仍是 in_progress，app 向负责人注入暂停通知（5 分钟内找安全停点、提交、`task_update(todo)` 释放），10 分钟后仍未释放则告警并通知用户（不强制终止）；review 状态不处理。界面：任务条目 / 详情 / 左栏任务号旁显示 ⏰ 窗口，窗口外的 todo 标灰色"等待执行时段" |
| cancelled | 已取消 | |

**讨论**：needs-user 等待回答 →（用户回复后自动）**answered 已回答** →（agent 确认无后续问题）settled 已定论；需要追问时回到 needs-user，会话之间继续讨论用 discussing（TK-71）。

**讨论归档**：已定论满 5 分钟的讨论在右栏自动折叠到"已归档"组（TK-78），D-1 也不例外（TK-90）；用户可以给讨论打 **Pin**，被 Pin 的讨论不归档并置顶（TK-91）。

### 3.2.2 协作约定

- **派单**由 task-manager 负责：用 MCP `worker_list()` 实时查询闲置 worker，按 taskFilter 匹配；architect 建任务后不直接派单（TK-58）。**已被 [dispatch.md](dispatch.md)（D-32）取代：app 按档位与复杂度 / 确定性派单，taskFilter 与指定执行者废弃。**
- **协作对象实时查询**：提示词不内嵌团队名单，需要联系其他会话时先调用 `agent_list()`（TK-64）。名单变化不会让提示词版本落后；提示词因规则或配置变化落后时，会话在空闲时自动重启（TK-65）。
- 用户需要回答的问题一律走 `question_to_user` / 讨论，知会用 `message_to_user`（TK-30）。
- **任务依赖**（TK-127，2026-11-17 用户定）：
  - 依赖写在结构化字段 `dependsOn`（任务号列表）里，系统会校验引用的任务是否存在、有没有自依赖或循环；
  - 有依赖的任务在依赖全部满足（merged / released / done）后才会被 app 派单（D-32），服务端强制；依赖未满足的任务不派、不可认领；
  - 依赖被取消或出现循环时，task-manager 上报 architect 裁决。
- **发布授权**：发布默认由用户手动执行（D-9）。用户明确说"某任务完成后发布"时，architect 建发布任务并在合并后运行 `release.sh`；发布前须确认使用的是 develop 上最新的脚本。
- **代码签名**（TK-117，详见 `docs/signing.md`）：固定签名身份，macOS 隐私授权（网络卷等）跨版本保持。身份选择顺序（TK-261）：`FLAGSHIP_SIGN_IDENTITY` → 钥匙串里有效的 Apple Development 身份（带 Team ID，钥匙串分区固定，更新后不再反复弹密码）→ 自签名 `Flagship Local Signing`（需运行一次 `scripts/setup-signing.sh`）→ ad-hoc 并警告。

### 3.2.4 计划任务 scheduler（TK-110、TK-111、TK-119）

- 用户或 agent 要"定期做某事"时建计划任务，编号 `S-n`，用 5 段 cron 加可选时区（IANA）描述触发规则。存于 `<dataDir>/projects/<slug>/schedulers/`。为与任务的执行时段字段 `schedule` 区分，统一称 scheduler。
- 到点按模板新建一个普通任务（标题附时间，`createdBy = scheduler:S-n`），由 app 按规则派单（D-32）。
- `skipIfOpen`（默认开）：上次生成的任务还没结束就跳过本次。app 关闭期间错过的触发，启动时最多补跑一次。
- MCP：`scheduler_create / list / get / update / run_now / delete`（delete 是归档）。triage 把"每天 / 每周…做某事"转给 task-manager（指令明确时）或 architect。
- 界面：左栏 scheduler 分组；详情顶部是摘要卡（规则、状态、下次触发、操作），下面是设置、任务模板和运行记录表格。

### 3.2.5 Monitor（TK-120、TK-121、TK-124，D-10、D-11）

- 监视型会话 `kind: monitor`：**不从任务队列取活**（不被派单，`task_claim` 拒绝），可以建任务、通知用户、提问。默认模型 sonnet，context 上限 200k（自动压缩）。
- 文件：`<dataDir>/projects/<slug>/monitors/<名字>/`，包括 `watch.sh`、`instructions.md`（处理要求）、`monitor.json`（启用 / 批准 / 节流参数）、`history/`（旧版本）。
- app 常驻运行脚本，按行收集 stdout 合批注入：首行到达后等 30 秒合批，两批之间至少隔 120 秒，每批最多 500 行（超出只保留最新部分并注明省略行数）。Monitor 忙时排队。脚本退出按退避重启，连续失败 5 次停住并告警。
- **审批**：
  - agent 创建的 Monitor 须用户在界面批准后才运行；用户在界面亲自新建的直接运行。
  - **脚本内容一旦变更（含回退到历史版本），批准即失效、脚本停止，须用户重新批准**（D-11 选 1，TK-124）；只改处理要求或节流参数直接生效。
- architect 与 worker 可用 `monitor_create / list / get / update / delete` 调整；每次改动都写 history 并在时间线留痕。
- architect 遇到"持续盯着某日志或状态、出现某情况就处理"的需求时，设计成 Monitor。脚本必须轻量：优先 `tail -F` 或事件订阅，轮询间隔不低于 30 秒。

### 3.2.6 设置与密钥（D-31，TK-198）

- 所有可配置项都在设置页（`settings.json` 存非敏感项，每项标注"立即 / 重启 app / 重启会话"生效）；不再使用 `.env` / `.env.local`。
- token 类变量（profile 的 `secretKeys`）经 Electron `safeStorage`（macOS 钥匙串）加密后存数据目录 `secrets.json`（权限 0600），界面只显示"已配置"，值不进设置、日志、仓库。加密不可用时设置页提示并拒绝保存，不退回明文。
- 旧 `.env.local` 首次读取时自动导入密钥库并改名 `.env.local.migrated`（库里已有同名键以库为准）。
- 设置页的模型配置：profile 编辑（端点 / 模型映射 / 密钥）、每个 profile 的"测试连接"、模型 context 上限（会话启动时注入）与价格覆盖（立即生效）。脚本类开关（发布推送、签名身份等）暂不进设置页。

### 3.2.3 成本面板（TK-72、TK-73，D-6）

独立于项目的窗口，按项目 / agent / 任务查看消耗（左栏 context 占用的上限：官方模型 opus / sonnet / haiku 默认 1M，第三方模型带 `[1m]` 才按 1M，否则 200k，可在设置中覆盖，TK-92），含每日消耗曲线（总计及各模块：triage、architect、worker、reviewer、task-manager）。金额按 API 等价价格估算（价格表可在设置中修改），只读取 transcript 中的 token 用量、模型与时间，不读消息正文、不上传数据。任务归集按执行时间窗口；infra 会话计入"调度开销"，architect 未归属到任务的部分计入"需求与架构"。

**成本面板是过渡窗口（用户 2026-11-27 要求，TK-318，复用总览的 TK-312 机制）**：成本面板加载完成后，任一项目窗口获得焦点（用户点击项目窗口、⌃数字 / 菜单切换、新开项目窗口）即自动关闭成本面板，不弹确认；关闭时照常取消成本订阅。加载完成前的焦点事件（例如从项目窗口打开成本面板时）不关闭；焦点切到总览、其他 app、系统对话框时不关闭。

**实时（10 分钟）曲线（TK-317）**：成本面板「实时」视图，按 10 分钟统计的等效金额曲线。
- **每分钟统计、常驻入库**：主进程**常驻**每分钟增量扫描一次所有已启动（含后台运行）项目的 transcript（不再依赖成本面板是否打开；app 启动时立即扫一次，补上关闭期间的用量）。扫描后把新增消息按**消息时间所在的分钟 + 会话名 + 模型**汇总，追加写入 `<数据目录>/cost/<slug>/minutes.jsonl`。
- **`minutes.jsonl` 格式**：每行 `{ "minute": "<ISO 分钟起点，UTC>", "agent": "<会话名>", "model": "...", "input", "output", "cacheRead", "cacheWrite", "messages" }`，只存 token 与计数，不存正文，也不存金额。迟到的消息（transcript 写入晚于该分钟）归到它自己的消息时间所在分钟——实现是追加增量行、读取时同 key 求和合并，文件只增不乱。
- **首次上线回填**：`minutes.jsonl` 不存在时用 `usage.jsonl` 一次性回填（原子写入，可重入）；全量重建索引时一并重建。
- **保留 30 天**：超过 30 天的行定期（最多每小时一次）裁掉，同时把合并后的结果原子重写（压缩）。日 / 小时统计仍由 `usage.jsonl` 提供，不受影响。
- **等效金额在查询时计算**：用当前价格表（内置价格 + `costPrices` 覆盖）把 token 折算成美元 / 人民币，所以调整价格后曲线随之更新。分档价（glm-4.7）按「本行平均每条消息的 token 数」选档。
- **查询**：`costRealtime({ range: 6h | 24h | 3d, series: total | project | agent, projects? })` 返回 10 分钟桶（本地时间对齐整 10 分钟、连续、没有消耗补 0）、当前进行中的桶，以及最近 10 分钟 / 最近 1 小时的合计。
- **界面**：「实时」tab 顶部显示最近 10 分钟 / 最近 1 小时的等效金额；折线图复用总览的图表（图例可开关，悬停显示桶时间 / 金额 / tokens；金额 / tokens 与 $ / ¥ 切换）；最右侧当前 10 分钟桶用虚线与空心点标为「进行中」。面板打开时主进程每分钟统计完推送变化，界面另每分钟兜底刷新一次。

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
- **讨论详情**（TK-112、TK-113、TK-123）：
  - 问题陈述和每条回复各是一张卡片，用户的回复用不同底色；正文里的标题降级渲染，不比卡片头大；
  - 默认展开问题陈述、最后一条和待回答的提问，中间各条折叠成一行预览；
  - "下一个问题"按钮（`⌘⇧↓`）跳到下一个待回答的讨论。
- **Memory 页面**（TK-109）：在角色 memory 下方只读显示 Claude Code 自动 memory（`~/.claude/projects/<主仓库 slug>/memory/`，按 git 主仓库存，同一仓库所有会话共用）。
- **重启阻塞定位**（TK-114）：更新重启被未提交输入卡住时，点击右上角提示会跳到并聚焦阻塞的输入框；有多处时依次轮转。

### 4.3 全局搜索 ⌘P（D-59，TK-320）

- **入口**：主窗口任何地方按 **⌘P**（主进程 `before-input-event` 拦截，输入框聚焦时也生效）打开居中浮层；右栏「已完成」组头的 🔍 打开浮层并预选「任务」页签。快捷键列表（⌘/）里有 ⌘P。
- **布局**：输入框 → 页签（全部 / 任务 / 讨论 / agent / Monitor / scheduler / 阶段，⌘← / ⌘→ 切换）→ 左侧结果列表、右侧预览（类型、编号、状态 / 负责人 / 阶段等属性、更新时间、正文前几行、命中片段）→ 底部按键提示。实时搜索，去抖 ≤50ms。
- **动作**：任务 / 讨论 ↩ 打开详情；agent（worker 与 triage / reviewer / task-manager）与 Monitor 显示两行（终端在上、设置在下），↩ 打开终端、⇧↩ 打开设置；scheduler ↩ 打开设置；阶段 ↩ 在 Roadmap 中定位。↑↓ 移动高亮，↩ 执行高亮行，⇧↩ 执行高亮对象的设置；Esc 关闭，执行动作后浮层关闭。
- **编号模式**：输入匹配 `^\s*(tk|[stmwdp])-?\d*$`（不区分大小写）。只有字母时列出该类全部（按编号）；带数字时按编号前缀匹配，编号完全相等的排第一。
- **文本模式**：命中档位 名字 > 标题 > 内容 > 历史记录（进展记录、留言、讨论回复）；多个词 AND，不区分大小写。名字 / 标题另支持子序列模糊与拼音首字母（如「关闭窗口」= `gbck`），内容 / 历史只做包含匹配。同档内：包含匹配在模糊之前 → 未结束的在前 → 按更新时间倒序。内容 / 历史命中显示高亮片段与位置（如「进展记录 · 11-25」）。类型前缀 `t:` `d:` `w:` `m:` `s:` `p:` 限定类型。
- **分组**：「全部」页签按 任务、讨论、agent、Monitor、scheduler、阶段 分组，每组最多 5 条，超出显示「更多（N）」（点击或 ↩ 切到该类页签）；编号模式下编号精确命中所在的组排最前。单类型页签显示完整列表。
- **最近访问**：输入为空时显示最近打开过的 10 个对象（打开详情 / 终端 / 设置都算，同一对象只出现一次）。存在主进程的项目数据目录 `search-recent.json`，按项目、跨窗口共享，不用 localStorage。
- **索引**：主进程为每个项目建内存索引（拼音首字母由 pinyin-pro 在主进程计算并缓存），项目事件流有新事件时标脏、下次查询时重建；agent 状态每次查询现算。查询走 IPC，300+ 任务时 <50ms；只搜当前项目。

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
