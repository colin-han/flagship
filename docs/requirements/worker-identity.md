# Worker 编号（W-n）与显示名

> 依据：D-56 定论；实现：TK-290（数据模型、迁移、MCP、提示词）、TK-291（界面）。

## 概念

| 概念 | 例子 | 说明 |
|---|---|---|
| 编号 `workerId` | `1`，会话之间 / 工具参数里写 `W-1`（对用户说话写显示名） | 只有 architect（固定 `W-0`）与 worker 有；项目内自增，**删除后不复用**（`project.json` 的 `nextWorkerId` 记录下一个） |
| 显示名 `displayName` | `W-H-1`、`前端小王` | 创建时按规则生成一次，之后改槽位 / 模型都不自动变；可手动改名；项目内唯一（大小写不敏感） |
| 内部角色名 `role` | `worker-1`、`w-5` | 决定会话名、worktree 目录、任务分支归属；**已有 worker 保持不变**，新 worker 为 `w-<编号>` |
| 会话名 | `flagship-worker-1` | SendMessage 用；由 slug + 内部角色名生成 |

triage / reviewer / task-manager / Monitor 没有编号，继续用角色名。

## 显示名自动命名

- 绑定 Profile 槽位：`W-{槽位首字母}-{序号}`，槽位取最后一段的首字母大写：`worker-high` → `H`、`worker-middle` → `M`、`worker-low` → `L`、`plan` → `P`。
- 写死模型：`W-{模型}-{序号}`，模型转大写、非字母数字换成 `_`、合并连续 `_` 并去掉首尾：`glm-5.7-flash[1m]` → `W-GLM_5_7_FLASH_1M-1`。
- 序号 = 项目内同前缀已有最大序号 + 1（不回填空缺）。

显示名校验：非空、≤40 字符、不含换行 / 制表符 / 反引号 / `|` / 括号、不能写成 `W-n` 形式（避免与编号混淆）、项目内唯一。

## 迁移（打开项目时执行一次）

`ProjectStore.get()` 读取 `project.json` 时执行；**`nextWorkerId` 存在即视为已迁移**，之后只给缺编号的会话补号（幂等）。改写前备份为 `project.json.bak-<时间戳>`，日志前缀 `[迁移]`。

| 原角色 | 编号 | 显示名 | 槽位 |
|---|---|---|---|
| architect | W-0 | Architect | plan |
| worker-1 | W-1 | W-H-1 | worker-high |
| worker-2 | W-2 | W-M-1 | worker-middle |
| worker-3 | W-3 | W-M-2 | worker-middle |
| worker-4（没有 worker-4 时 `worker-ui` 视为 worker-4） | W-4 | W-L-1 | worker-low |

- 绑定 `worker-*` 槽位后，旧的手动档位 `tier` 去掉（档位由槽位决定）。
- 其他 `worker-N`（N≥5）保留编号 N；其他名字的 worker 排在最大编号之后，按自动命名规则取显示名。
- 项目没有引用 Profile 时改为引用 `Claude Official`（全局设置里不存在该 Profile 时保持不引用，并在日志说明）。
- 运行中的会话不打断：配置变化按既有机制在当前任务完成后重启生效。

新建项目时直接分配编号（architect → W-0，worker-N → W-N，显示名按模型自动命名），不走上面的迁移映射。新增 worker 时分配下一个编号，内部角色名 `w-<编号>`。

## 引用与存储

- **存储不改写**：任务的 `assignee` / `lastAssignee`、事件的 actor、成本记录等仍存会话名；对外输出时映射为 `W-n（显示名）`（输出层映射，避免改写历史数据、避免会话名与内部角色名两套口径）。历史自由文本不改写存储，但**渲染时**把其中的会话名、内部角色名、`W-n` 换成当前显示名（`src/shared/humanizeNames.ts`：时间线事件摘要、任务详情进展记录、系统通知），改名后历史也按新名字显示。
- MCP 输出：`agent_list`、`worker_list` 显示 `W-n（显示名）` + SendMessage 用的会话名；`task_list`、`task_get` 的负责人 / 创建人显示 `W-n（显示名）`，`task_get` 另附负责人会话名。
- MCP 输入：`session_wake`、`session_restart`、`worker_set_disabled`、`session_slot_set`、`worker_rename` 的会话参数接受 `W-n`、显示名（大小写不敏感）、内部角色名、会话名。
- 改名：MCP `worker_rename(worker, displayName)`（仅 architect / task-manager）；界面经 `updateSession(role, { displayName })`。改名写一条时间线事件，编号与会话名不变。
- 共享解析模块：`src/shared/workerIdentity.ts`（`workerRef` / `parseWorkerRef` / `resolveSession` / `labelOfSessionName` / `autoDisplayName` / `validateDisplayName` / `migrateWorkerIdentity`）。

## Monitor 与 Scheduler（TK-293）

Monitor（改名自早期的监视型会话叫法，代码、存储、界面、MCP 已全部改名，无遗留）和 scheduler 采用同样的「编号 + 显示名」约定。

- **Monitor 编号 `M-n`**：项目内自增，删除（归档）后不复用。已有 Monitor 在启动加载时按创建时间分配 `M-1`、`M-2`…，原名字作显示名；会话名与 worktree 目录（如旧 Monitor 的 `<slug>-health-…`）保持不变，只是内部字段。新建的 Monitor 内部名为 `m-<编号>`，显示名必填（`monitor_create` 的 `name`）。存放在 `monitors/<内部名>/monitor.json` 的 `monitorId` / `displayName`。
- **Scheduler 编号 `S-n`**：本来就有；`name` 字段退化为显示名，引用一律用 `S-n`，输出写成 `S-n（显示名）`。
- **统一的显示名规则**（worker、Monitor、scheduler）：去掉首尾空白后非空、不超过 40 字；允许中文和任意特殊字符，仅禁止换行 / 制表符等控制字符，也不能写成 `W-n` / `M-n` / `S-n` 的形式；**三类合起来在项目内唯一，不分大小写**；改名不检查引用。
- **迁移**（启动时，幂等，改写前备份）：
  - `project.json` 里 `sessions[].kind` 的旧值改为 `monitor`；
  - 项目数据目录里旧名的 Monitor 目录改为 `monitors/`、其中的旧配置文件名改为 `monitor.json`、旧锁文件改为 `monitors.lock`（新旧目录同时存在时以 `monitors/` 为准并写日志）；
  - `events.jsonl` 中事件类型的旧前缀改为 `monitor_*`，`configTargets[].kind` 的旧值同步改写（备份 `events.jsonl.bak-<时间>`）；具体旧名常量只出现在迁移代码里；
  - 显示名去重：按 worker（编号）→ Monitor（编号）→ scheduler（`S-n`）的顺序保留先出现的，给后面重名的追加 ` (2)`、` (3)`…，写日志。
- **MCP**：`monitor_create` / `monitor_list` / `monitor_get` / `monitor_update` / `monitor_delete`（参数 `monitor` 接受 `M-n`、显示名、内部名、会话名；不再保留旧工具名），`monitor_rename(monitor, displayName)` 与 `scheduler_update(id, name)` 仅 architect / task-manager 可改名。
- **@**：输入框里 `@M-n` / `@S-n` 与原来的名字写法等价（消息交 architect 调整对象本身）；@ 列表的显示格式由 TK-294 调整。
- 共享模块：`src/shared/monitorIdentity.ts`（`monitorRef` / `parseMonitorRef` / `resolveMonitor` / `assignMonitorIdentities`）与 `workerIdentity.ts` 里的 `validateDisplayName` / `dedupeDisplayNames`；迁移代码 `src/main/migrations/monitorRename.ts`（仓库里唯一允许出现旧名的地方）。

## @ 列表与标签（TK-294）

- 主入口 @ 列表统一显示 `{显示名} ({编号}) - {描述}`：worker / architect 为 `W-n`（描述 = 档位 · 状态），Monitor 为 `M-n`（描述 = summary），scheduler 为 `S-n`（描述 = cron 文字 · 任务标题），讨论 / 任务 / 阶段为 `D-n` / `TK-n` / `P-n`（显示名用标题，描述 = 状态）；infra 会话没有编号，写角色名与职责。可按显示名、编号、描述搜索。
- 选中后输入框里插入文本标签 `@显示名 (编号)`（光标紧跟标签时退格整体删除）；**提交时序列化为 `@编号`**（`@W-1`、`@M-1`、`@S-2`），后端按编号解析收件人。用户手打 `@W-1` 同样识别。
- 时间线 / 讨论 / 任务留言里渲染用户消息时，把 `@W-n` / `@M-n` / `@S-n` 显示成加粗的 `@显示名 (编号)`，显示名取当前值，改名后历史消息同步变化。
- 成本面板「任务」页的 agent 筛选下拉显示 `显示名 (W-n)`。

## 对用户说话统一用显示名（TK-446）

用户的要求：向用户提起 worker 时用显示名，不用编号；其他对象（Monitor、scheduler、architect）一样。

- **提示词**（`common.md`）：`message_to_user` / `question_to_user` / 讨论 / 任务留言 / 讨论主题里写显示名，不写 `W-n` / `M-n` / `S-n`，也不写内部会话名；显示名会变，写之前先查 `agent_list` / `worker_list`。任务、讨论、阶段仍写 `TK-n` / `D-n` / `P-n`。会话之间与工具参数里仍可用编号，SendMessage 用会话名。
- **app 文案**：时间线事件摘要、任务详情进展记录、系统通知里出现的会话名 / 内部角色名 / `W-n`，渲染 / 发出时换成当前显示名；没有显示名的会话保持原样，`@W-n` 提及由 `decorateMentions` 处理。
