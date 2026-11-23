# Worker 编号（W-n）与显示名

> 依据：D-56 定论；实现：TK-290（数据模型、迁移、MCP、提示词）、TK-291（界面）。

## 概念

| 概念 | 例子 | 说明 |
|---|---|---|
| 编号 `workerId` | `1`，对外写 `W-1` | 只有 architect（固定 `W-0`）与 worker 有；项目内自增，**删除后不复用**（`project.json` 的 `nextWorkerId` 记录下一个） |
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

- **存储不改写**：任务的 `assignee` / `lastAssignee`、事件的 actor、成本记录等仍存会话名；对外输出时映射为 `W-n（显示名）`（输出层映射，避免改写历史数据、避免会话名与内部角色名两套口径）。历史自由文本不改写。
- MCP 输出：`agent_list`、`worker_list` 显示 `W-n（显示名）` + SendMessage 用的会话名；`task_list`、`task_get` 的负责人 / 创建人显示 `W-n（显示名）`，`task_get` 另附负责人会话名。
- MCP 输入：`session_wake`、`session_restart`、`worker_set_disabled`、`session_slot_set`、`worker_rename` 的会话参数接受 `W-n`、显示名（大小写不敏感）、内部角色名、会话名。
- 改名：MCP `worker_rename(worker, displayName)`（仅 architect / task-manager）；界面经 `updateSession(role, { displayName })`。改名写一条时间线事件，编号与会话名不变。
- 共享解析模块：`src/shared/workerIdentity.ts`（`workerRef` / `parseWorkerRef` / `resolveSession` / `labelOfSessionName` / `autoDisplayName` / `validateDisplayName` / `migrateWorkerIdentity`）。
