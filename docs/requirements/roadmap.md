# Flagship 完善路线（MVP0 之后）

> 关联讨论：`D-1 requirement`。本文是"完善这个项目"这一目标的展开，随 D-1 的结论持续更新。
> 总体愿景见 [overview.md](overview.md)；MVP0 设计见 `docs/superpowers/specs/2026-11-13-flagship-mvp0-design.md`。
> 标注 **[待定]** 的条目依赖 D-1 中的问题答复；**[建议]** 为 architect 的默认提议，用户可推翻。

## 1. 现状（2026-11-13，develop @ 520f91d）

MVP0 已实现并在用自身驱动开发：

| 模块 | 现状 |
|---|---|
| 存储 | ProjectStore（JSON）、BoardStore（讨论/任务 markdown + frontmatter）、EventLog（events.jsonl），原子写入 + 文件锁 |
| 会话 | `claude --bg` 托管四个会话（triage / architect / worker-1 / reviewer），`claude agents --json` 轮询忙闲，`claude attach` + node-pty 挂载终端；env profile 经 `--settings env` 注入并做启动自检 |
| MCP | 本地 HTTP MCP 服务：讨论、任务、合并、`post_to_user`、`project_info`、`session_hello`、`route_note` |
| 编排 | 新项目表单 → worktree → 信任预置 → D-1 → 启动会话；triageBridge 把主入口输入与讨论回复注入 triage |
| 界面 | 左栏会话列表、中栏主入口时间线 / 终端、右栏讨论/任务/Workers 三段 + 详情抽屉 |
| 交付 | `electron-builder` macOS arm64 打包、`scripts/install-local.sh` 本地安装 |
| 质量 | vitest 单测覆盖 main 进程存储/git/会话/MCP 与部分渲染逻辑；ESLint 0 error |

MVP0 明确不包含：watchdog、worker manager、reviewer 质量/策略审查、多平台、签名/公证、自动更新、系统通知、完善的多项目体验。

## 2. 候选完善方向

按主题分组，每组给出 architect 建议的优先级。最终范围与顺序以 D-1 结论为准。

### A. 闭环可靠性（P0，已定）

flagship 用自己开发自己，闭环任何一环卡住都会让开发停摆。

- A1 **合并后自动更新运行中的 app 的提示**：develop 有新合并时，在界面提示"有可安装的新版本"，一键触发 `install-local.sh`（仍需用户确认）。[建议]
- A2 **会话异常的可见性**：会话离线、`session_hello` 自检不一致、长时间 busy 无输出等，在左栏和主入口明确告警（watchdog 的最小子集，不含自动修复）。[建议]
- A3 **消息投递可观测**：SendMessage 被扣住/失败无法被 app 感知，至少在任务长时间停留在 `review` / `claimed` 时提示用户。[建议]
- A4 **会话重启的上下文恢复**：会话被重建（`--resume` 失败、新建）后，自动注入"你是谁、手上有哪些任务"的恢复提示。[建议]

### B. reviewer 真正审查（P1，已定）

- B1 质量审查：合并前跑 `lint` / `typecheck` / `test`，失败打回并附输出。
- B2 策略一致性：对照 `docs/requirements/` 与已 `settled` 的讨论检查实现是否相悖。
- B3 打回原因结构化（冲突 / 检查失败 / 审查意见），任务详情中可见。

### C. watchdog 与 worker manager（C3 为 P1，其余延后）

- C1 watchdog：周期巡检会话状态、MCP 服务、worktree 脏状态、卡住的任务，异常 `post_to_user`；是否允许自动重启会话 [待定]。
- C2 worker manager：通过主入口指令增删 worker、改模型/env profile，对应 worktree 与会话的创建与回收。
- C3 界面上直接增删 worker（不经 agent）。

### D. 界面与体验（P1，已定）

- D1 主入口时间线：分页/搜索、按会话与事件类型过滤、未读定位。
- D2 任务详情：显示分支 diff 摘要、合并提交链接、进展记录时间线。
- D3 讨论详情：引用回复、`needs-user` 讨论的待答问题清单化。
- D4 系统通知：有 `needs-user` 讨论或合并失败时发 macOS 通知。
- D5 设置页：MCP 端口、env profile 管理（自定义供应商/模型映射）、默认模型。

### E. 多项目（多窗口 P1；其余延后）

- E0 **多窗口**：每个窗口打开一个项目（用户新增需求，TK-2）。
- E1 项目切换、项目归档/删除（含会话停止与 worktree 清理确认）。
- E2 对既有项目（非 flagship 自身）的创建流程打磨：仓库校验、主工作分支不存在时的处理、`.gitignore` / CLAUDE.md 检查。

### F. 工程与交付（延后）

- F1 渲染层组件测试 / 端到端冒烟（Playwright + Electron）。
- F2 CI（本地 pre-commit 或 GitHub Actions）跑 lint / typecheck / test。
- F3 签名、公证、自动更新；Intel / 多平台。[待定]

## 3. 待澄清问题

D-1 中 Q1~Q8 已由用户"全部接受"建议默认值（2026-11-13），结论见第 4 节。新问题另开讨论。

## 4. 结论记录

### D-1（2026-11-13，用户全部接受建议）

| # | 问题 | 结论 |
|---|---|---|
| Q1 | 下一阶段重点 | 按 **A → B → D** 推进；C、E、F 延后（例外：多窗口 E0、界面配置 worker C3 由用户直接提出，按 P1 做） |
| Q2 | reviewer 审查强度 | 合并前强制跑仓库声明的检查（flagship：lint / typecheck / test），失败打回；需求一致性审查只给意见、不阻塞 |
| Q3 | app 自我更新 | ~~develop 领先时提示 + 一键安装，需用户确认~~（TK-7 已实现）→ **2026-11-13 用户变更**：`main` 前进即自动构建、安装、重启，失败自动回滚（TK-19）；`autoUpdate=false` 可退回只提示 |
| Q4 | watchdog 自主权 | 先只告警，不自动重启 |
| Q5 | worker 数量与模型 | 增到 2 个 worker，均用 sonnet；TK-9 落地前由用户手改 `project.json` 后重启 |
| Q6 | 多项目 | 暂不管理其他仓库；但支持多窗口（TK-2） |
| Q7 | 系统通知 | 需要（D4） |
| Q8 | 平台与发布 | 暂不做签名/公证/自动更新/其他平台，仅 macOS arm64 本地安装 |

## 5. 任务索引

| 任务 | 方向 | 优先级 | 依赖 |
|---|---|---|---|
| TK-2 多窗口：每个窗口打开一个项目 | E0 | P1 | — |
| TK-4 会话启动/重建后恢复工作上下文（提示词） | A4 | P0 | — |
| TK-5 reviewer 合并前跑检查 + 非阻塞需求一致性意见 | B1、B2 | P1 | — |
| TK-6 停滞任务提示与会话异常汇总（renderer） | A2、A3 | P1 | — |
| TK-7 develop 有新合并时提示并一键安装 | A1 | P1 | TK-2 |
| TK-8 macOS 系统通知 | D4 | P2 | TK-2 |
| TK-9 界面中配置 worker（用户要求尽快做，视同 P0） | C3 | P1 | TK-2 |
| TK-10 左栏会话列表分组：infra 组（默认折叠）与 worker 组 | D | P1 | — |
| TK-11 新增 infra 会话 task-manager | C | P1 | TK-9 |
| TK-13 发布：develop 快进到 main 并本地安装（手动） | 发布 | P0 | — |
| TK-14 主入口时间线事件折叠分组 | D1 | P1 | — |
| TK-15 排查偶发失败的单测 | F | P2 | — |
| TK-16 worker 自定义名称与取任务过滤提示词 | C | P1 | TK-11 |
| TK-17 任务指定执行者，认领时校验 | C | P1 | TK-16 |
| TK-18 右栏已完成任务折叠 | D | P1 | — |
| TK-19 main 前进时自动构建、安装、重启（带回滚） | A1 | P1 | — |
| TK-20 界面一键发布（调用 release.sh） | A1 | P2 | TK-19、TK-23 |
| TK-22 triage 不回报转发，改为用户消息气泡角标 | D1 | P1 | — |
| TK-23 发布脚本 scripts/release.sh | 发布 | P1 | — |

### 用户新增需求的设计决定（2026-11-13，设计方定，用户可推翻）

- architect 归 worker 组（第一个 worker）；infra 组为 triage、reviewer、task-manager、worker-manager。
- task-manager 默认模型 haiku，cwd 为主仓库（只读）；只做看板简单操作，不拆任务、不写代码/文档、不做 git 操作。
- `task_update` 新增 `priority`、`title` 参数；变更写入进展记录。
- 已有项目打开时缺少 task-manager 则自动补入配置；其他会话需重启才能看到新名单。
- **发布模型**（D-2 定）：`develop` 是集成分支，`main` 是发布分支。发布只用 `scripts/release.sh [patch|minor|major]`（TK-23）：从 `main` 建 `release/v<版本>` → 合并 `develop` → 升级 `package.json` 版本号并提交 → install / lint / typecheck / test / build 全部通过 → `main` 快进到发布分支并打本地 tag。不修改 develop、不 push。界面一键发布（TK-20）调用该脚本。
- **"热加载"的实现方式**（D-2 定）：打包版无法热替换主进程，因此采用"自动构建 + 安装 + 重启"（TK-19）。agent 会话由 `claude --bg` 托管，不受影响；窗口和项目由 `openProjects` 恢复。安装前在构建目录跑检查，失败不装、不重试；安装前备份 `.Flagship.app.prev`；新版 90 秒内未写 `launch-ok` 则自动回滚。**重启时机**：任一窗口的任一输入框有未提交内容、或有进行中的提交时不重启，并在输入框上方提示；全部干净后才重启。终端输入属于 claude 会话，不纳入判定。
- **worker 名字与专长**（TK-16）：名字即角色名（会话名 `<slug>-<名字>`），创建后不可改；`SessionConfig.kind='worker'` 标识 worker（旧的 `worker-N` 自动推断）；`taskFilter`（markdown）限定取任务范围，可修改，会话重启后生效。
- **任务指定执行者**（TK-17）：任务可选字段 `worker`；指定后只有该 worker 能 `task_claim`；由 architect 按专长指定，或由 task-manager 按用户指令指定。
