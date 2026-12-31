# Agent 操控 Flagship（MCP 开放与用户确认）

> 来源：D-67（2026-12-01 用户定论）。本文是工具清单、风险分级与确认协议的规格；实现见任务索引。

## 1. 目标

让 agent 通过 MCP 做目前只能在界面上做的事：创建项目、修改项目设置、修改应用设置、修改会话设置等。凡是写入类调用，都要**用户在界面上确认之后，由 app 执行**。

## 2. 调用范围（D-67 定）

| 规则 | 内容 |
|---|---|
| 谁能写 | **只有 architect**（R1 / R2 写入类工具）。其他会话调用写入类工具时直接拒绝，提示「仅 architect 可用」 |
| 谁能读 | 所有会话都能用 R0 只读工具 |
| 作用范围 | **只能改调用者所在的项目**；唯一的例外是创建新项目。传入其他项目会被直接拒绝，不进入确认 |

推论：新项目创建后属于另一个项目，architect 无法再修改它。因此 `flagship_project_create` 必须一次带齐初始配置（仓库、主工作分支、会话与模型 Profile、图标、Artifact 目录等），在同一次确认里展示。

## 3. 风险分级与工具清单

| 级别 | 含义 | 确认 |
|---|---|---|
| R0 只读 | 无副作用；密钥一律打码，只返回「已设置 / 未设置」 | 免确认，记入日志 |
| R1 本项目、可逆 | 只影响本项目，可以改回去 | 逐次确认；可选「30 分钟内免确认」（见 §5） |
| R2 高风险 | 影响全局；能执行任意命令；改变 API 地址或密钥；会持续产生费用 | **始终逐次确认**，弹窗红色醒目 |
| R3 不开放 | 不提供工具 | — |

工具名以 `flagship_` 为前缀，与现有任务 / 讨论类工具区分。下表是首批清单，实现时可以合并成带 `patch` 参数的工具，但级别不能降低。

### R0 只读
- `flagship_project_list` / `flagship_project_get`：项目列表；本项目设置。
- `flagship_app_settings_get`：应用设置，密钥打码。
- `flagship_model_list`：Model Provider / Profile / 默认值与智能 Profile 映射，不含密钥值。
- `flagship_session_config_get`：会话配置，包括模型、槽位、档位、禁用状态、context 上限。
- 其他：可用 skill 列表、Git 状态、成本汇总等，复用现有查询。

### R1 本项目、可逆
- `flagship_project_update`：项目显示名、图标、主题色、Artifact 目录（沿用 TK-351 的校验与自动建目录）、各角色附加提示词、禁用插件等项目级开关。**不含** `worktreeSetup` 与 `mergeChecks`，它们属于 R2。
- `flagship_session_update`：会话的模型、Profile 槽位绑定、显示名、context 上限、禁用 / 启用（含自动恢复时间）、worker 档位。
- `flagship_worker_add`：新增 worker。

### R2 高风险
- `flagship_project_create`：对已有仓库新建项目，一次带齐初始配置（见 §2）。会建 worktree、拉起会话、持续产生费用。
- `flagship_project_update` 中的 `worktreeSetup` 钩子脚本：会执行任意命令。
- `flagship_project_update` 中的 `mergeChecks` 合并前检查（TK-421）：reviewer 合并前、worker 提交前都会执行这些命令，同样整个请求升为 R2；`flagship_project_create` 也可以带它。改了检查命令（含子仓库的）必须带 `summary`，确认卡先显示它、命令折叠在下面；用户允许后 app 先试跑，跑得起来才写入，见 [merge-checks.md](merge-checks.md) §4。字段说明见 [merge-checks.md](merge-checks.md)。
- `flagship_app_settings_update`：应用设置，包括自动更新、通知、终端、禁用插件的全局默认值等。
- `flagship_model_upsert`：新建 / 修改 Model Provider（含 base URL）或 Profile、默认 Provider / Profile、智能 Profile 映射。
- `flagship_secret_set`：写入密钥。只能写，不返回、不回显，弹窗里也只显示「将写入 <变量名>（长度 n）」。
- `flagship_worker_remove`；`flagship_project_close` / `flagship_project_archive`；`flagship_sessions_restart_all`。

### R3 不开放（D-67 定）
- 读取任何密钥明文；
- 删除项目数据，以及删除 worktree 和分支；
- 向其他会话的终端写入；
- 发布、安装更新（发布仍由 architect 执行 `release.sh`）。

## 4. 确认协议

```mermaid
sequenceDiagram
    participant A as architect
    participant App as Flagship app
    participant U as 用户
    A->>App: flagship_xxx(参数, reason)
    App->>App: 校验调用者 / 项目范围 / 参数，生成变更预览
    App-->>A: 立即返回「待确认 C-n」（R0 直接返回结果）
    App->>U: 确认弹窗
    U->>App: 允许 / 拒绝（可附备注）
    App->>App: 允许 → 核对目标未变 → 执行
    App-->>A: 注入 [flagship-event] C-n 结果
```

- **参数**：所有写入类工具都有必填的 `reason`（为什么要改），在弹窗中显示。
- **立即返回**：工具不阻塞，返回 `C-n`、级别和变更预览摘要。调用方按「不要等待」的规则结束本轮。
- **弹窗内容**：
  - 调用者 `W-0（显示名）`、工具名、级别（R2 用红色）；
  - 目标：本项目名，创建时为新项目名；
  - 逐字段 diff（改前 → 改后），密钥只显示变量名；
  - 理由。
  - 按钮：「允许」「拒绝」，可以附备注；R1 另有「本会话 30 分钟内同类操作不再确认」勾选框（见 §5）。
- **弹窗位置**：显示在该项目的窗口里。项目没有打开窗口时，用系统通知提示，点击后打开项目窗口。多个待确认请求排队，逐个处理。
- **由 app 执行**：批准后由 app 执行，agent 不用再调用。执行前核对目标字段的当前值是否仍等于预览里的「改前」值，不等就作废（结果：`stale`），由 agent 重新发起。
- **一次请求带多项改动**：一个请求可以包含多个字段或多个对象，作为整体确认、整体执行。执行中任何一步失败，就回滚已经生效的部分；回滚不了的在结果里列出。
- **超时**：30 分钟没有处理即作废（结果：`expired`）。时间线上的确认卡片会显示状态。
- **结果事件**：`[flagship-event] C-n 已允许并执行 / 已拒绝（备注）/ 已作废（原因）`，附执行结果或错误。

## 5. 免确认（只限 R1）

- 确认 R1 请求时，可以勾选「本会话 30 分钟内同类操作不再确认」。「同类」指同一个工具名，加上同一个项目。
- 授权期内同类调用直接执行，结果同步返回，但同样记入时间线（标注「免确认：沿用 C-n 的授权」）。
- R2 始终逐次确认，不受授权影响。授权可以在设置页查看和撤销；会话重启或 app 重启后失效。

## 6. 留痕

- 每次调用（R0 也算）都记入日志；写入类的请求、决定、执行结果记入时间线事件。
- 设置页列出「agent 操作记录」：最近的请求、决定人、diff、结果。

## 7. 实现拆分

1. 确认框架：待确认队列、执行器、事件注入、确认弹窗与免确认授权，再加一个 R1 示范工具贯通全流程。
2. R0 只读工具。
3. R1 / R2 写入工具（依赖 1、2）。

## 8. 实现状态

### TK-356：确认框架 + R1 示范工具

- **请求存储**：项目数据目录 `agent-requests.json`，字段见 `src/shared/agentControl.ts` 的 `AgentRequest`。
  - 编号 `C-n` 项目内自增，app 重启后仍在。
  - 待确认的全部保留，已结束的保留最近 200 条。
- **改动的表示**：一个请求是一组改动 `{对象, 字段, 改前, 改后}`，即 `AgentOp`。
  - 工具只负责生成改动和读写字段，接口是 `AgentToolHandler.read / write`。
  - 核对、执行、回滚由框架统一完成：
    - 允许后先逐项核对当前值是否等于「改前」，任何一项不等就整体 `stale`；
    - 然后依次写入；某一步失败时，按相反顺序把已写入的项写回「改前」值；
    - 回滚也失败的项列在结果里。
- **超时**：已打开的项目每 30 秒扫一次；没有窗口、只服务 MCP 的项目，在有请求后也会启动扫描。列出请求或做决定之前也会先扫一次。
- **结果通知**：`[flagship-event] C-n（工具） 已允许并执行 / 已被用户拒绝 / 已作废 / 执行失败 …`，走现有的注入队列：休眠的会话会被唤醒，忙碌时排队。免确认执行的结果同步返回给调用者，不另外注入。
- **时间线**：
  - `agent_request` 是请求卡片，默认展开，状态随请求实时变化；
  - `agent_result` 是结果，会折进事件组。
  - 只有「请求确认」类事件会发系统通知（项目窗口在前台时不发）。点通知会打开项目窗口，弹窗自动出现。
- **免确认授权**：只保存在内存里，app 重启后失效。
  - 授权时记下会话本次运行的标识（后台会话 id，没有时用进程号），会话重启后标识变化，授权即失效。
  - 设置 →「会话」→「agent 免确认授权」里可以查看和撤销。
- **调用方校验**：在 MCP 工具层完成。
  - 写入类工具只允许 architect 调用。
  - `project` 参数可选，缺省为本项目；传入其他项目时直接拒绝。
  - 参数先按界面入口的同一套规则预校验（显示名唯一、context 上限、只有 worker 能禁用等），不合法的直接报错，不进入确认。
- **示范工具 `flagship_session_update`（R1）**：可改显示名、context 上限、禁用 / 启用（可带 `until`）。写入复用界面入口：`updateSessionOnCtx` / `setDisabled`。
- **还没做**：设置页「agent 操作记录」（§6）。

### TK-358：R1 / R2 写入工具

- **工具与级别**（都基于同一框架：生成改动 → 待确认 → 用户允许 → 核对改前值 → 执行，失败回滚）：
  - R1：`flagship_session_update`（补齐 model / modelProvider / profileSlot / tier；禁用的自动恢复时间 `until` 早已支持）、`flagship_project_update`（名称、目标、发布分支、图标、主题色、附加提示词、空闲休眠、Profile 引用、Artifact 目录）、`flagship_worker_add`。
  - R2：`flagship_project_update` 里带 `worktreeSetup` 或 `mergeChecks`（整个请求升为 R2，该项标红；TK-421 加入 `mergeChecks`）、`flagship_project_create`、`flagship_app_settings_update`、`flagship_model_upsert`、`flagship_secret_set`、`flagship_worker_remove`、`flagship_project_close`、`flagship_project_archive`、`flagship_sessions_restart_all`。R2 勾选「免确认」无效。
- **实现位置**：`src/main/agentControl/{projectUpdate,settingsTools,miscTools}.ts` 生成改动与执行器；`src/main/mcp/agentTools.ts` 注册工具（zod 校验、只允许 architect、`project` 参数只能是本项目，`flagship_project_create` 除外）；`src/main/controller/agentControlOps.ts` 的 `buildAgentWriteDeps` 把执行器接到界面已有的实现（`updateProjectSettingsOnCtx`、`addWorkerOnCtx`、`removeWorkerOnCtx`、`updateSettings`、`setEnvSecret`、`restartSessionsOf`、项目生命周期），没有另写业务逻辑。
- **改动的表示**：
  - 应用设置的一个顶层键、或 `键:子键`（如 `modelProviders:glm`）是一项改动，`null` = 恢复默认 / 删除；可改的键见 `settingsTools.ts` 的 `APP_SETTING_SCHEMAS`（claudePath、MCP 端口、内部状态不开放，模型相关走 `flagship_model_upsert`）。
  - Provider 的 base URL 变化时该项带 `warn`，弹窗里红色标出，字段名里写明新旧 URL。
  - `AgentOp.payload`：执行用的完整数据（非密钥，界面不显示），新建项目的完整配置放在这里，其余行只是展示。
- **`flagship_secret_set`**：值只存在 app 内存里的 `SecretVault`（约 40 分钟过期，取出即删），请求文件、时间线、diff、日志、返回值里都没有值，只有变量名与长度；app 重启后值丢失，请求会失败并提示重新发起。
- **创建项目**：不占用任何窗口，项目激活后在后台运行；`worktreeRoot` 缺省 `~/.flagship/worktrees/<slug>`。创建无法自动回滚（删除项目数据属 R3）。
- **关闭 / 归档**：用户已在确认弹窗里允许，不再弹「有 agent 正在工作」的二次确认；调用者自己的会话也会停止，收不到结果事件（时间线上有记录）。
- **R3 故意不开放**（没有对应工具）：读取密钥明文、删除项目数据 / worktree / 分支、向其他终端写入、发布。
