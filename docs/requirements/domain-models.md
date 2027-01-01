# 统一领域模型

## 结论先说

**值得做，但只收 7 处，不全面重构。** 这 7 处都已经出过错，或者现在就不一致。其余重复大多无害，硬抽象只会增加复杂度。

依据是 2026-12-31 对整个代码库的扫描（约 700 个非测试代码文件），加上 11 月 19 日以来的提交和任务记录：

- 约 60 个修复任务里，能确认是「同一条规则有几处实现，改的时候漏了一处」的约 10 个。总量不大，但集中在少数几个领域。
- 每个任务平均改 9 个代码文件，中位数是 5 个。改得最散的是改名和统一类任务。

## 要统一的 7 处

| 序 | 模型 | 统一什么 | 现在的问题 | 大约改 |
|---|---|---|---|---|
| 1 | **消息投递** | 发送方只说明是哪类消息：用户消息、必须送达的通知、可以丢的提醒。要不要立即送达、唤醒会话、存盘，由一处决定 | 几十处各自决定。同类问题修过 TK-582、TK-616、TK-353、TK-406，这次又发现任务留言漏了（TK-724） | 10 个文件 |
| 2 | **时间线事件** | 事件带明确的类型和字段，中文文字只用来显示 | 通知、统计、费用靠匹配中文文字识别事件，改一句话就会坏。费用统计已经因此认不出派单（TK-725） | 14 个 |
| 3 | **任务状态** | 是否收尾、是否占用 worker、是否已进入主工作分支、显示什么名称；改状态走同一个入口 | 直接比较状态的代码约 242 处，分布在 54 个文件。搜索、总协调者和任务列表对同一状态叫法不同；父子任务能被手动标成「已合并」 | 30 个 |
| 4 | **会话状态** | 是否在忙、是否异常、显示什么名称 | 「忙」和「异常」各有两种定义。例如手动停用的会话，左栏算异常，总览不算 | 12 个 |
| 5 | **app 管理的目录** | 建立、检出提交、依赖变了重装、初始化失败重试、清理 | 合并目录在依赖变化或初始化失败后不会重装，全量测试目录和父任务目录会。以前出过 TK-607、TK-166 | 10 个 |
| 6 | **一次性 agent** | 只读限制、不读密钥文件、超时、清理残留进程、记录用量 | 启动方式有 4 套，只有调研助手禁止读取密钥文件，验证 agent 和合并审查没有 | 12 个 |
| 7 | **合并检查的字段定义** | 有哪些字段、怎么校验、给 agent 的说明 | 手写了几份。建项目助手不认「全量通过后自动发布」 | 5 个 |

数据文件的读写也有同样的问题，已由 TK-726 提供共用的读取方式，之后改到哪个服务就顺手换过去，不单独立项。

## 不建议动的

- **话题状态和提问表单**：已经集中在一处。
- **界面操作和 MCP 工具**：核心函数已经共用，两边的权限本来就不同。
- **合并、验证、全量测试、直改的整条流程**：触发、作废和恢复的规则不同，合成一条反而更难改。
- **把常驻会话和一次性 agent 合成一种**：生命周期完全不同。
- **各种锁合成一个**：只补一张说明表，写清谁和谁互斥。
- **界面和主进程之间的接口声明**：一个功能常要同时改 4 个文件，麻烦，但很少因此出错，先不动。
- **几个特别大的文件**：需要时再拆，和领域模型是两回事。

## 怎么防止再走偏

只统一一次不够，以后的新功能还会各写各的。每个模型完成时都要做到：

1. **自动检查**：在模型之外再写同样的判断，测试就失败。例如在别处直接比较任务状态是否收尾。确实有理由的，登记并写明原因。
2. **写进本文**：每个模型写明在哪个文件、负责什么、怎么用。
3. **写进仓库的 `CLAUDE.md`**：新功能要判断这些规则时，先用已有的模型。

现有的目录守护测试就是这样做的，已经拦下过 3 次用错目录。

## 先后

| 批次 | 内容 | 什么时候 |
|---|---|---|
| 一 | 1 消息投递、2 时间线事件、4 会话状态 | 现在就能开始；1 和 2 分别排在 TK-724、TK-725 之后 |
| 二 | 3 任务状态、5 app 管理的目录、6 一次性 agent | 等 TK-710（多仓库项目）合回，它正在大改这些代码 |
| 和 TK-723 一起 | 7 合并检查的字段定义 | 已完成，用法见「模型 7」 |

- 每个模型一个任务，单独合并，做完一个就能停。
- 除了表里写明的不一致，不改变现有行为。
- 统一用词和改变量名的 TK-716、TK-718 排在第二批之后，免得同一处代码改两遍。

## 模型 1：消息投递（TK-729）

app 给会话发消息只走 `InjectionService.deliver(ctx, 会话名, key, text, 类别)`（`src/main/controller/injection.ts`）。类别与三项行为定义在 `src/main/project/delivery.ts`，发送方只选类别：

| 类别 | 用于 | 忙碌时也写出 | 唤醒 | 落盘（重启后仍送） |
|---|---|---|---|---|
| `user` | 用户的话 | 是 | 是 | 是 |
| `notice` | 只发这一次、丢了没有别处会补的通知 | 否 | 是 | 是 |
| `reminder` | 之后会再查再发，或过时就没有意义的提醒（资源让出、使用时间到期、顺延、缺席、仍被占用等） | 否 | 是 | 否 |
| `passive` | 捎带的知会，不值得为它唤醒 | 否 | 否 | 是 |
| `report-urgent` / `report` | 调研报告：落盘与补送由调研记录负责 | 仅急件 | 仅急件 | 否 |

- 拿不准选 `notice`。
- **重启后补送的 `notice`（TK-735）**：落盘时记下类别。与任务有关的（互斥资源授予、强制释放、挂起排队、联合挂起，key 形如 `前缀:TK-n:…`）补送前核对：任务已收尾或已不存在、或收件会话已不再和任务有关，就丢弃；仍然成立的才送。只有仍然成立、需要会话处理的才唤醒休眠会话（互斥资源相关的），且项目已启动。合并结果（`merge-result:TK-n:…`）不丢弃、照常送达；只有任务被打回，或仍未收尾且归该会话时才唤醒，合并成功等已收尾的只送达、不唤醒（TK-736）。其余补送的 `notice` 不唤醒，等它醒来再写出。判断在 `src/main/project/noticeReplay.ts`，`passive` 保持原样。旧的存盘条目没有类别，按原来的方式处理。
- 消息前缀只在 `src/shared/messagePrefix.ts`；「用户是否正在打字」只在 `src/main/session/inputGuard.ts`。
- triage、外部消息、调研报告各有自己的时机规则，仍是各自的队列。
- 「正在打字 / 有对话框就先不写」目前只有外部消息做：它不论忙闲都立即写，来源是外部程序，宁可晚到（`external-messages.md` 第 3 节）。注入队列只在空闲时写，停在提问 / 权限提示的会话状态是 `waiting`，不会写入；`user` 类忙碌时写出也要求状态是 `busy`。空闲或忙碌时输入框里的草稿没有检查，是否要补未定。
- 守护测试 `tests/main/project/deliveryGuard.test.ts`：直接入队、直接写终端、自己传开关、手写前缀都会失败；确有理由的在测试里登记。

## 模型 2：时间线事件（TK-730）

**在哪**：`src/shared/eventAction.ts`。

**负责什么**：一条事件「发生了什么」。事件的 `action` 字段（`EventAction`，随事件存进时间线数据库的 `data` 列，表结构不变）记类型和要用到的值，例如派单、确认接受、状态从哪到哪、合并或打回、话题状态、转发给谁、失败类别、巡检告警。`text` 只用于显示。

**怎么用**：

- **读**：一律 `eventAction(e)`，不匹配 `e.text`。任务流转用 `shared/taskFlow.ts` 的 `taskFlowStep`。
- **写**：写事件时填 `action`。没有合适的类型，就在 `EventAction` 里加一种。
- **旧记录**：没有 `action` 的，由 `eventAction.ts` 里的兜底按当时的文字转换，不改写已有数据。兜底里的文字是历史记录写过的，改现在的文案时不用动它，也不要为新事件往里加规则。

**自动检查**：`tests/main/eventTextGuard.test.ts` 用类型检查器找出兜底文件之外匹配 `FlagshipEvent.text` 的代码，出现就失败；确实不是识别事件的登记在该测试的 `ALLOWED` 里并写明理由。`tests/main/eventAction.test.ts` 核对新事件、旧文字事件、改过文案的事件结果一致。

**仍按文字判断的**：

- 送达记录（`deliveries` 表）的「收件人正忙」：那张表只有说明文字，没有单独的列（`isBusyNote`）。
- 旧的例行会话状态在 SQLite 里按通配符过滤（`ROUTINE_STATUS_GLOBS`）。
- 调研结果按正文里的标记防止重复发送；右键菜单从正文里取 TK-n / D-n。这两处读的是内容，不是识别事件。
- 自动拉起放弃时记的错误事件不填 `action`：是否算启动 / 初始化失败取决于最后一次失败的原始报错，只在文字里。

**不在范围内**：`packages/dsh-plugin` 的事件存在插件自己的存储里，Flagship 不读，没有按文字识别它们的地方，所以不填 `action`。

## 模型 3：任务状态（TK-732）

**在哪**：`packages/board-core/src/taskStatus.ts`（分类、名称、是否已进主工作分支）、`taskRules.ts`（迁移表）、`src/main/store/taskStatus.ts`（改状态的唯一入口 `setTaskStatus`）。

| 判断 | 含哪些状态 |
|---|---|
| `isTaskClosed` 已收尾 | merged / released / done / cancelled |
| `isTaskFinished` 已完成 | merged / released / done |
| `isTaskLanded` 已合进目标分支 | merged / released |
| `occupiesWorker` 占着 worker | in_progress / rejected |
| `hasUnfinishedWork` 名下还有活（含待合并） | in_progress / review / rejected |
| `isTaskPending` 还有要推进的事 | todo / in_progress / review / rejected |
| `isTaskUnstarted` 没在进行 | todo / blocked |
| `isTaskUnsubmitted` 还没提交合并、没挂起 | todo / in_progress / rejected |

`occupiesWorker` 与 `hasUnfinishedWork` 含义不同，不要合并。

**显示名称**：`taskStatusName(任务, 全部任务, 有没有发布分支)`：只合入了父任务分支的显示「已合入父任务」，合并后有发布分支显示「待发布」，否则「已完成」。任务列表的「打回」是小标签的简写。

**父任务取消后**：已合入它分支的子任务不算完成（不进完成数和小结），但阶段按收尾算，阶段仍能完成。

**改状态**：一律 `setTaskStatus(任务, 目标状态, 时间)`。它按迁移表校验，并清负责人、清等待条件、计打回次数、记合并与发布时间；进展和事件由调用方写。只有 app 能做的迁移在 `APP_TRANSITIONS`，调用时传 `'app'`。父任务、子任务不能用 `task_update` 手动标为已合并。

**自动检查**：`tests/main/taskStatusGuard.test.ts` 找出定义之外的状态集合、名称表、多状态比较和直接给 `status` 赋值；确实特殊的登记在 `ALLOWED` 里并写明理由。`tests/shared/taskStatus.test.ts` 按表核对分类和名称。

**行为对照补充**：

- `rejectionCount` 按「状态变为已打回」计数，手动打回和不带原因的驳回也算；只用于「多次被打回」的提醒。
- MCP 的 `task_list` / `task_get` 对待派单的任务也显示等待原因，和界面用同一份判断。

## 模型 4：会话状态（TK-731）

**在哪**：`src/shared/sessionState.ts`。

**负责什么**：一个会话是否活着、在忙、异常，以及状态的显示名称。界面还需要知道会话是不是被手动停止或停用了：`SessionRuntime.expectedOffline`，由 main 推给界面前填（`src/main/controller/sessionViews.ts`）。

| 判断 | 含哪些状态 | 用在哪 |
|---|---|---|
| `isAliveStatus` 活着 | busy / idle / waiting | 进程在运行，可以附着终端 |
| `isRunningStatus` 在运行 | 活着的，加 starting | 停止、改配置要处理到它们；角色开关 |
| `isBusyStatus` 在忙 | busy / starting / waiting | 重启、后台空闲关闭、关窗口、停项目前的确认 |
| `isWorkingStatus` 手上有事 | busy / waiting | 巡检看负责人有没有在处理（启动中另有处理） |
| `isFreeStatus` 空着 | idle / dormant | 派单 |
| `isStoppedStatus` 停着 | dormant / offline | 项目是否已休眠 |
| `isDownStatus` 掉线 | offline / failed | 巡检告警、断开终端 |
| `isWritableStatus` 可写输入 | idle / busy | 投递消息 |

**异常**（`sessionProblem`，左栏与总览共用）：巡检告警、需要登录、启动失败、环境自检不一致、疑似卡住、离线。手动停止或停用且确实没在运行的会话，只保留巡检告警。

**`starting` 算不算忙**：算（重启、关闭会打断启动）。例外：角色开关要等会话空闲才停，启动中的会等到它空闲或超时；预唤醒的会话在启动阶段不打断项目的空闲计时。

**和原来不同的地方**：等用户答复（waiting）现在也挡住后台空闲关闭、并出现在关窗口和停项目的确认里；停用的 worker 左栏不再标异常；总览把需要登录、疑似卡住也列为异常；状态名称以左栏为准（@ 列表、总协调者、搜索里的「启动中」「等待中」「等待」改为「连接中…」「等待应答」）。

**限额休眠是例外**：额度用完时的强制休眠（`hibernate` 的 `force`，只由 `src/main/controller/quota.ts` 使用）会休眠 `waiting` 的会话，因为这时会话已无法工作；其他路径不得使用 `force`。

**自动检查**：`tests/main/sessionStateGuard.test.ts` 找出定义之外的状态集合、名称表和多状态比较；确实是另一种口径的登记在该测试的 `ALLOWED` 里并写明理由。`tests/shared/sessionState.test.ts` 按表核对每种状态。

## 模型 5：app 管理的目录（TK-733）

**在哪**：`src/main/git/appDirs.ts`。各目录自己特有的做法仍在原处：`review/mergeDir.ts`（从 reviewer 目录搬迁）、`fullTest/fullTestDir.ts`（全量测试、验证与试跑目录）、`review/parentDirs.ts`。

**负责什么**：

| 事情 | 用什么 |
|---|---|
| 归属登记（登记文件名；没有登记而路径已存在就不碰） | `MERGE_DIR`、`FULL_TEST_DIR`、`VERIFY_DIR`、`TRIAL_DIR`、`PARENT_DIRS_FILE` |
| 和会话重名（不分大小写） | `nameTaken` |
| 列出 app 建过的目录（归档、删除项目、费用统计） | `ownedAppDirs` |
| 建出只检出提交的目录 | `createDetached` |
| 会不会丢东西 | `dirtyFiles`、`headSaved` |
| 要不要重装依赖 | `depsStale`、`changesDependencies`（清单加一条就支持新的工具，已含 `patches/`） |

**和原来不同的地方**：合并目录记下依赖是按哪个提交装的，主工作分支改了依赖或上次初始化失败就在下次使用前重装，试合并进来的改动改了依赖时当场重装（以前只在第一次初始化，失败也记为就绪；升级前登记的目录会重装一次）；`patches/` 变化算依赖变化；合并目录和测试目录的重名判断改为不分大小写。

**进程残留**：直改检查和初始化脚本也登记进程，app 意外退出后打开项目时结束。直改检查连同后代一起结束；初始化脚本只结束还没跑完的脚本的进程组，脚本已经跑完的、单独成组的后台服务都不动。直改检查重启后重跑时，资源被独占就等空出来。

**自动检查**：`tests/main/appDirsGuard.test.ts` 找出 `appDirs.ts` 之外写登记文件名或拼这些目录路径的代码。

## 模型 6：一次性 agent 的启动（TK-734）

**在哪**：`src/main/session/oneShotClaude.ts`（唯一启动处），禁读密钥清单 `session/secretPaths.ts`。合并审查、验证（含 memory 改进）、调研、活动总结都走这里。失败归因只运行测试命令，不启动 claude。

| 事情 | 用什么 |
|---|---|
| 只读参数（含禁读密钥，不读个人与仓库设置、不连别的 MCP） | `readOnlyArgs` |
| 在已有的 `--settings` 内容上并入禁读密钥规则 | `denySecretsSettings` |
| 模型与 Provider、进程环境 | `oneShotRuntime` + `requireRuntime`、`oneShotEnv` |
| 启动、超时（不算电脑休眠）、取消、结束整个进程组 | `runOneShot`（内部 `runClaude`） |
| 进程登记、app 重启后清理 | `procDir`、`recoverOneShots` |
| 在跑列表、执行计数 | `runningOneShots`、`source` |
| 读输出、错误分类、记用量 | `parseClaudeOutput`、`requireResult` / `retryableError`、`usageOf` + `recordUsage` |

**新增一种**：写提示词和输出格式，在 `OneShotSource` 加一个来源名，然后：

1. `requireRuntime(() => oneShotRuntime(…))` 取模型与 Provider；
2. `runOneShot(binary, readOnlyArgs({ model, system }), input, { cwd, env: oneShotEnv(…), timeoutMs, signal, what, source, procDir })`；
3. `parseClaudeOutput` → `usageOf` → `recordUsage` → `requireResult`，再按自己的格式读 `result`。

超时时长、重试次数和重试间隔由调用方决定。

**不并入的**：

- 活动总结有意用最小环境和空工作目录、不带任何工具，只共用启动、超时、取消、进程组清理和代理设置。
- 总协调者和建项目助手是对话式的。建项目助手的参数自己拼，但只读和禁读密钥的规则与这一层相同（`--setting-sources ''` + `denySecretsSettings`），仓库根的 `CLAUDE.md` 由它自己用 Read 读。它没有 Bash（claude 会直接执行 `git show` 这类只读命令，能读出已提交的密钥文件），git 历史和分支走与调研助手相同的受限查询（`git_log` / `git_show` / `git_diff` / `git_blame`，另有 `git_branches`），命中密钥清单的文件不给内容。合并审查同样看不到这些文件的内容，审查意见里按改动列表写明「以下文件内容没有核对」。

**自动检查**：`tests/main/oneShotGuard.test.ts` 找出这一层之外启动 `claude -p` 的代码，例外登记在 `ALLOWED` 里；`tests/main/session/oneShotAgents.test.ts` 逐个断言每种只读 agent 的禁读规则。

## 模型 7：合并检查的字段定义（TK-723）

**在哪**：`src/shared/mergeCheckFields.ts`。

**负责什么**：`mergeChecks` 有哪些字段（含各层子字段）、每个字段给 agent 看的说明。取值规则（长度、条数、单行、`{files}` 不能加引号等）仍只在 `src/shared/mergeChecks.ts` 的 `normalizeMergeChecks`。

**怎么用**：

- **加字段**：先改 `MergeChecks` 类型，再在 `MERGE_CHECK_FIELDS` 里加一行。漏了或写错类型，类型检查就报错。
- **校验未知字段**：`normalizeMergeChecks` 用 `mergeCheckKeys()` 取这一层允许的字段，不另写名单。
- **MCP 工具的参数**：`flagship_project_update`、`flagship_project_create` 和建项目助手的 `setup_settings` 都用 `src/main/mcp/mergeChecksParam.ts` 的 `mergeChecksParam`，由字段定义生成；写错的字段会报错，不会被悄悄丢掉。

**和原来不同的地方**：建项目助手现在也认「全量通过后自动发布」（`full.autoRelease`）。

**自动检查**：`tests/main/mcp/mergeChecksFields.test.ts` 核对几个工具接受的字段和定义一致；`tests/main/mergeChecksGuard.test.ts`（TK-741）扫描 `src/`、`packages/`，别处手写一份合并检查的字段名单（对象的属性名或数组里的字符串列出 4 个以上专有字段）就失败。确需例外的登记在该测试的 `EXEMPT`，写明原因（目前只有渲染层的表单状态 `mergeChecksLogic.ts`）。

## 需要统一的说法

- **任务状态名称**：以任务列表现在的显示为准，即「待发布」和「已完成」，搜索和总协调者跟着改。
- **父任务取消后**：已经合入父任务分支的子任务不算完成，因为没有进入主工作分支。
- **手动停用的会话**：不算异常。
- **正在等用户答复的会话**：算忙，不会被重启或休眠。

## 结论

用户 2026-12-31 确认：7 处都统一，分两批做；「需要统一的说法」都同意。每个模型单独一个任务，完成时要配自动检查，并把用法写进本文。不建议动的部分保持原样。
