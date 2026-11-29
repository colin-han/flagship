# Flagship 完善路线（MVP0 之后）

> 关联讨论：`D-1 requirement`。本文是"完善这个项目"这一目标的展开，随 D-1 的结论持续更新。
> 总体愿景见 [overview.md](overview.md)；MVP0 设计见 `docs/superpowers/specs/2026-11-13-flagship-mvp0-design.md`。
> 标注 **[待定]** 的条目依赖 D-1 中的问题答复；**[建议]** 为 architect 的默认提议，用户可推翻。

> **看板重置说明（2026-11-29）**：项目的看板数据在 2026-11-29 被重置，之前约 330 个任务、59 个讨论和各阶段（P-1 ~ P-6）的看板记录都不在了，本目录的文档成为需求与决定的唯一记录。**本文及各需求文档里的 TK-n / D-n / P-n 默认指重置前旧看板的编号**；重置后的新看板从 TK-1 / D-1 重新计数，引用新看板的对象时写明「新看板」。第 4 节里标注「据提交记录补记」的条目，只有提交记录可查，原讨论正文已丢失。

## 1. 现状（2026-11-13，develop @ 520f91d）

MVP0 已实现并在用自身驱动开发：

| 模块 | 现状 |
|---|---|
| 存储 | ProjectStore（JSON）、BoardStore（讨论/任务 markdown + frontmatter）、EventLog（events.jsonl），原子写入 + 文件锁 |
| 会话 | `claude --bg` 托管四个会话（triage / architect / worker-1 / reviewer），`claude agents --json` 轮询忙闲，`claude attach` + node-pty 挂载终端；Model Provider 经 `--settings env` 注入并做启动自检 |
| MCP | 本地 HTTP MCP 服务：讨论、任务、合并、`post_to_user`、`project_info`、`session_hello`、`route_note` |
| 编排 | 新项目表单 → worktree → 信任预置 → D-1 → 启动会话；triageBridge 把主入口输入与讨论回复注入 triage |
| 界面 | 左栏会话列表、中栏主入口时间线 / 终端、右栏讨论/任务/Git 三段（Workers 已并入左栏 Worker 组，TK-141）+ 详情抽屉 |
| 交付 | `electron-builder` macOS 打包（架构跟随本机 CPU）、`scripts/install-local.sh` 本地安装 |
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
- C2 worker manager：通过主入口指令增删 worker、改模型/Model Provider，对应 worktree 与会话的创建与回收。
- C3 界面上直接增删 worker（不经 agent）。

### D. 界面与体验（P1，已定）

- D1 主入口时间线：分页/搜索、按会话与事件类型过滤、未读定位。
- D2 任务详情：显示分支 diff 摘要、合并提交链接、进展记录时间线。
- D3 讨论详情：引用回复、`needs-user` 讨论的待答问题清单化。
- D4 系统通知：有 `needs-user` 讨论或合并失败时发 macOS 通知。
- D5 设置页：MCP 端口、Model Provider 管理（自定义供应商/模型映射）、默认模型。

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

### D-2（2026-11-13，自动更新与发布）

见第 5 节"发布模型""热加载"两条。

### D-3（2026-11-13，需求回顾，用户接受建议）

| # | 事项 | 结论 |
|---|---|---|
| 1 | 无分支任务可标"已完成"（`done` 状态） | 做（TK-35，P1） |
| 2 | 嵌套仓库支持（elm-workspace） | 设计讨论 D-4 |
| 3 | 会话异常巡检告警（watchdog 最小版，只告警） | 做（TK-36，P2） |
| 4 | 打回原因结构化（B3） | 做（TK-37，P2） |
| 5 | 设置页（D5） | 做（TK-38，P2） |
| 6 | 任务详情 diff 摘要与合并提交（D2） | 延后 |
| 7 | 时间线搜索与过滤（D1） | 延后 |
| 8 | 项目归档 / 删除（E1） | 延后 |
| 9 | worker manager 会话（C2） | 不做（界面配置已够用） |
| 10 | 端到端冒烟测试与 pre-commit（F1、F2） | 延后 |
| 11 | 签名公证、其他平台（F3） | 不做 |

### D-4（2026-11-13，嵌套仓库）

- 增加创建 worktree 后的钩子命令（TK-40）；elm-query 配置为 `./scripts/bootstrap.sh`。
- 增加项目级附加提示词（TK-44），用于多仓库的分支 / 合并约定。
- 原 coord-team 的 tmux 团队由用户自行停用后，再打开 elm-query。

### D-5（2026-11-16，残留会话）

- 停止 2 个与受管会话同名的旧后台会话；TK-70 增加游离会话检测与预防。

### D-6（2026-11-16，成本面板）

- 全部接受建议：API 等价价格估算、按执行时间窗口归集到任务、包含历史数据、只读 usage。
- 补充：每日消耗曲线，含各模块（组件 / 角色）曲线。

### D-22（2026-11-19，Roadmap 阶段）

- 项目分为多个阶段（`P-n`），同时只有一个进行中的阶段；未来阶段的任务不派单。详见 [phases.md](phases.md)。
- 不指定阶段的任务进入"随时"通道，照常派单，不影响阶段完成判定。P0 不受阶段限制。
- 阶段小结单独统计"计划外修复"。下一阶段由用户确认后再开始。
- 第一版界面做阶段列表加进度条，不做甘特图。

### D-23（2026-11-19，防发错项目的确认记录）

- 防发错确认框的三种选择（仍发到本项目 / 改发 / 取消）都记录为 `misdirect_check` 事件，写入当前项目的 `events.jsonl`，包含命中的关键词和消息前 200 个字符。triage 把关时用 MCP 工具 `misdirect_log` 记录。
- health-monitor 统计"仍发到本项目"的误报：同一关键词 24 小时内误报 ≥3 次时，先问用户怎么调整关键词，不自动修改。
- 检测顺序是先匹配当前项目的关键词，命中就不拦截，不命中才匹配其他项目。

### D-24（2026-11-19，只改前端时热更新）

- 发布内容只涉及 `src/renderer/**`，且 `package.json` 只改了 version 时：
  - 先跑 lint / typecheck / test，然后只构建 renderer，产物放进 `renderer-overlay`，各窗口 reload，不打包、不重启 app；
  - 任一步失败，或判定不了，就走完整安装。
- `src/shared/**` 有改动时一律完整安装。热更新默认开启，设置页可以关闭。

### P-1 第三方模型支持（GLM）阶段小结（2026-11-19 ~ 11-20，用户确认结束）

- **计划内完成 5 项**：
  - TK-189：GLM 预置 profile 模板、从 coser 导入、测试连接；
  - TK-191：成本统计支持 GLM；
  - TK-192：会话可选官方 Claude 或 GLM，左栏标出第三方模型；
  - TK-198：密钥改存 safeStorage，废弃 `.env.local`（D-31）；
  - TK-199：设置页改版。
- **计划外修复 15 项，占 75%**：
  - D-32 任务分配重构：TK-201 / 203 / 204 / 208（见 [dispatch.md](dispatch.md)）；
  - 会话可靠性：TK-193 意外离线自动拉起，以及 TK-197 / 205；
  - 界面与安全修复：TK-196 / 200 / 206 / 207 等。
- **退出标准**：
  - 预置模板与密钥存储已达成；
  - 真实 key 的端到端验证（TK-190）按用户决定移到"随时"通道，在阶段外继续；
  - 不兼容点的记录与降级处理随 TK-190 产出。
- **观察**：计划外修复占比偏高。原因是 D-32 重构和 D-30 暴露的可靠性问题集中在这个阶段处理。
- **下一阶段**：P-2 质量与验证（TK-187 / TK-188）已开始；P-3 / P-4 / P-5 的任务已拆好（TK-209 ~ TK-214）。

### P-2 质量与验证阶段小结（2026-11-20，用户在 D-37 确认结束）

- **计划内完成 2 项**：
  - TK-187：Playwright + Electron 端到端冒烟测试。`yarn e2e` 默认无打扰：窗口隐藏、不抢焦点、Dock 不出现图标（用户补充的要求）；
  - TK-188：本地 pre-commit 钩子跑 lint + typecheck；改了 `src/renderer` / `src/preload` 的任务，reviewer 合并前跑 e2e，失败就打回。
- **计划外插入 14 项，占 88%**：
  - 会话生命周期：TK-215 临时禁用 worker、TK-218 换模型 / profile 后以新会话启动、TK-224 token 限额自动挂起与恢复、TK-227 启动不恢复休眠会话并记录启动耗时；
  - 发布与签名：TK-220 签名回退时提醒、TK-226 bash 3.2 空数组导致证书签名失效（这是"每次发布都弹权限框"的根因）、TK-228 发布后不重复跑检查；
  - 界面：TK-217 / 219 模型下拉框、TK-222 项目快捷键提示、TK-223 选择题表单、TK-225 讨论附图与 mermaid 渲染；
  - 其他：TK-221 成本统计、TK-216 文档。
- **退出标准**：冒烟测试已接入 reviewer 合并检查。"连续两周没有合并后才发现交互失效"是观察项，需要持续跟踪。
- **观察**：会话生命周期的判定分散在 dispatch / staleRestart / offlineRecover / hibernate / 限额处理几处，同一批文件反复冲突（TK-190 / 215 / 218 / 224 / 227）。D-36 提议改成统一的 worker 状态机，等用户确认。
- **下一阶段**：P-3 多项目体验（TK-209 ~ TK-211）已开始。

### P-3 多项目体验阶段小结（2026-11-20 ~ 11-21，用户在 D-44 确认结束）

- **计划内完成 5 项**：
  - TK-209：项目的关闭、归档与删除（E1）；
  - TK-210：打磨“对已有仓库新建项目”流程（E2）；
  - TK-211：跨项目总览；
  - TK-248：退出验证，三种已有仓库从零建项目的 e2e；
  - TK-254：新建项目预检的「去信任」按钮，在内置终端拉起 claude 完成仓库信任。app 不写 `~/.claude.json`（D-43 方案 A）。
- **计划外插入 23 项，占 82%**：
  - 派单分级改造（D-40）：TK-242 / 246 文档、TK-243 后端与提示词、TK-244 界面、TK-245 worker 按需拉起与新项目默认 1H/2M/1L；
  - 路线图与入口：TK-230 主入口 @ 讨论 / 任务 / 阶段、TK-231 空阶段提醒、TK-233 阶段自动进入开关与 Roadmap 输入框、TK-237 未达标时直接补任务；
  - 多窗口：TK-252 总览改为独立窗口、TK-253 切换到未打开的项目时新开窗口；
  - 界面修复：TK-239 留言草稿阻塞重启、TK-241 转发标记靠右、TK-249 表单建议项预选（单选 name 冲突）、TK-251 新 app 图标（D-42）；
  - 测试稳定性：TK-232、TK-234 / 235 / 247（派单引擎用真实时钟、竞态）、TK-240（e2e 连续重跑失败）；
  - 发布与文档：TK-236、TK-250 发布，TK-229 文档。
- **退出标准**：
  - ① 三项都已上线（v0.3.34 / v0.3.35）；
  - ② 全流程只用界面操作，e2e 已通过。真机上的信任流程（真实 claude 的信任提示）未验证，按用户决定，下次发布后试一次，有问题再建修复任务。
- **观察**：计划外占比连续三个阶段都在 80% 以上，主要来自阶段中途用户提出的新需求。后续阶段可以预留缓冲，或把高频需求提前纳入计划。
- **下一阶段**：P-4 时间线与检索（TK-212 / TK-213）已开始。

### P-4 时间线与检索阶段小结（2026-11-21，用户在 D-45 确认结束）

- **计划内完成 2 项**：
  - TK-212：主入口时间线支持搜索、按会话 / 事件类型过滤、跳到未读、分页加载；
  - TK-213：任务详情的“改动”区块。执行中显示分支 diff 统计和提交数，已合并显示合并提交，点击可复制完整哈希。
- **计划外插入 3 项，占 60%**：TK-255 输入框 Enter 发送与多行模式、TK-256 巡检扣除系统休眠时间、TK-257 文档。
- **退出标准**：
  - ① 上千条事件里几秒内找到指定消息：搜索和过滤有 e2e，5000 条事件时首屏只渲染 200 条。遗留 `groupTimeline` 在 2 万条事件时耗时 253ms 且增长快于线性，另建 TK-259 跟进；
  - ② 任务详情能看到改动摘要：已实现。
  - 两条都只有自动化验证，真机效果在下次发布后观察。
- **下一阶段**：P-5 分发（TK-214）已开始。

### P-5 及之后（2026-11-21 ~ 11-29，看板重置前；小结无法重建）

看板重置后各阶段的任务归属与统计都不在了，以下按 develop 的提交记录（v0.3.57）整理，**不是阶段小结**：

- **P-5 分发**：发布脚本推送到全部远端（TK-313，D-58）；Apple 公证与 Intel / universal 构建（TK-214）在提交记录里没有实现。
- **P-6 手机远程**（[mobile.md](mobile.md)，D-48）：需求与协议文档（TK-264、TK-272）、中继（TK-265）、电脑端 RemoteService 与设置页（TK-267）、手机 PWA（TK-268）、费用估算（TK-269）、两端对接核对（TK-271）都已合入 develop。阿里云 FC 的实际部署与真机验证在提交记录里查不到，状态见 D-1。
- **同期并入的其他方向**：模型 Profile（D-51，[model-profiles.md](model-profiles.md)）、W-n 编号与显示名（D-56，[worker-identity.md](worker-identity.md)）、Claude 额度显示（D-49）、右键菜单与设置重组（D-52）、后台运行项目（D-57）、全局搜索（D-59）、设置页重构（TK-284 / 327 / 328 / 329）。

### D-49（2026-11-22 前后，Claude 额度显示；据提交记录补记）

- 用户同意增加额度 OAuth provider：读取本机 Claude Code 的凭据调用 `/api/oauth/usage`，得到 5 小时 / 周额度的已用百分比与重置时间，总览窗口显示额度行（TK-266）；手机远程快照复用同一数据（TK-271，见 [mobile.md](mobile.md) 第 8 节）。凭据只在本机使用、只上传数字。

### D-52（2026-11-22 前后，右键菜单与设置重组；据提交记录补记）

- agent / Monitor / scheduler 的右键菜单与设置界面按对象类型重组（TK-282）；之后讨论、任务详情与右栏列表也加了右键菜单（TK-302），主入口提供全窗口原生编辑菜单（TK-301）。

### D-57（2026-11-25，关窗后项目在后台继续运行；TK-303）

- 关闭项目窗口不再停止 agent，项目转为「后台运行」；需要停止用「停止项目并关闭窗口」或彻底关闭。总览列出后台项目。细则见 [overview.md](overview.md) 3.1.1。后台项目无事可做时自动关闭（TK-331）。

### D-58（2026-11-27 前后，发布推送范围；据提交记录补记）

- `release.sh` 默认把 `main` 与版本 tag 推送到 `git remote` 列出的全部远端（本仓库有 `origin` 与 `github`），按远端分别汇总结果，不强推（TK-313）；细则见 CLAUDE.md「发布流程」。

### D-59（2026-11-27 前后，全局搜索 ⌘P；TK-320）

- 细则见 [overview.md](overview.md) 4.3。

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
| TK-25 发布 v0.1.0 | 发布 | P1 | TK-23 |
| TK-26/27 详情面板调宽、点外部收起、草稿保护 | D | P1 | — |
| TK-28 一次性导入 coord-team 看板 → elm-query | 其他 | P1 | — |
| TK-29 输入框 @ 选 agent，@ 指名经 triage 原样转发 | D | P1 | — |
| TK-30 post_to_user 拆分为 message_to_user / question_to_user | D | P1 | TK-29 |
| TK-31 用户输入丢失检测与重发 | A3 | P1 | — |
| TK-32 终端行距与字号 | D | P1 | — |
| TK-33 task-manager 定期走查未完成任务的冲突 | C | P1 | — |
| TK-34 agent 专属 memory | C | P1 | TK-30、TK-33 |
| TK-35 done 状态 | — | P1 | — |
| TK-36 会话异常巡检告警 | A2、C1 | P2 | — |
| TK-37 打回原因结构化 | B3 | P2 | — |
| TK-38 设置页 | D5 | P2 | TK-32、TK-33 |
| TK-40 worktree 初始化钩子（worktreeSetup） | E2 | P1 | — |
| TK-41 发布 v0.2.0（首次自动更新验证通过） | 发布 | P1 | — |
| TK-42 应用图标：三桅帆船 | D | P2 | — |
| TK-43 左栏会话列表悬停抖动 | D | P1 | — |
| TK-44 项目级附加提示词 | E2 | P1 | TK-40 |
| TK-45 时间线折叠组告警口径 | D1 | P1 | — |
| TK-46 关窗停 agent、重启保留 agent 并恢复窗口 | A | P1 | — |
| TK-48 认领即执行中 | — | P1 | — |
| TK-49 watchdog 任务状态一致性巡检 | A | P1 | — |
| TK-50 左栏 worker 显示当前任务号 | D | P1 | — |
| TK-51 详情面板宽度按比例 | D | P2 | — |
| TK-52 更新重启被输入阻塞时的提示与 10 秒倒计时（每次重启都倒计时） | A1 | P1 | TK-46 |
| TK-53 修复不稳定用例（v0.2.2 发布失败） | F | P0 | — |
| TK-54 左栏显示会话 context 占用 | D | P2 | — |
| TK-55 @ 指名角标立即显示 + 提示词版本落后检测 | D | P1 | — |
| TK-56 指令明确的小任务由 task-manager 直接建 | C | P1 | — |
| TK-57 主入口粘贴图片与文件路径 | D | P1 | — |
| TK-58 task-manager 派单 + worker_list | C | P1 | — |
| TK-59 合并打回改为中性样式 | D | P2 | — |
| TK-60 启动加载界面 | D | P2 | — |
| TK-61 常驻重启入口 + session_restart | C | P1 | — |
| TK-62 自更新安装位置与重启目标一致 | A1 | P0 | — |
| TK-63 重新登录引导 | A | P1 | — |
| TK-64 提示词去名单化 + agent_list | C | P1 | — |
| TK-65 落后会话空闲自动重启，卡死显示错误 | A | P1 | — |
| TK-66 右栏 Git 状态段 + release branch 配置 | D | P1 | — |
| TK-67 任务"待发布"阶段（released） | D | P1 | TK-66 |
| TK-68 主入口草稿持久化 | D | P1 | — |
| TK-69 发布 v0.3.0 | 发布 | P1 | TK-66~68 |
| TK-70 游离会话检测 | A | P2 | — |
| TK-71 讨论"已回答"状态 | D | P1 | — |
| TK-72 成本统计引擎 | 成本 | P1 | — |
| TK-73 成本面板窗口 | 成本 | P1 | TK-72 |
| TK-74 docs：补记状态与 release branch 等 | docs | P2 | — |
| TK-75 watchdog：合并进行中、长时间命令、系统过载，reviewer 检查超时与分档 | A | P1 | — |
| TK-76 修复 loginEnv 不稳定用例 | F | P0 | — |
| TK-77 左栏加宽，限制状态区宽度 | D | P1 | — |
| TK-78 已定论讨论 5 分钟后自动归档 | D | P2 | — |
| TK-79 测试套件抗负载加固（用户要求 18:00 后再做） | F | P2 | — |
| TK-80 macOS 窗口被误判遮挡导致冻结 | D | P0 | — |
| TK-81 app 级共享会话轮询，收敛周期性 exec | 性能 | P0 | — |
| TK-82 成本面板窗口改用 baseWebPreferences | D | P1 | TK-80 |
| TK-83 后台会话关闭状态栏 | 性能 | P0 | — |
| TK-84 项目图标 | D | P1 | — |
| TK-85 发布合并后 develop 快进 | 发布 | P1 | — |
| TK-86 release.sh 推送 main 与 tag | 发布 | P1 | TK-85 |
| TK-87 agent 终端默认只读，"我要干预"后可输入 | D | P1 | — |
| TK-88 任务释放 / 暂停（notBefore） | C | P1 | — |
| TK-107 落后的 worker 在任务边界重启（不中途重启、待重启期间不派单）；reviewer 合并中不重启 | C | P1 | TK-65、TK-106 |
| TK-106 MCP 工具定义版本并入会话版本（app 升级后空闲会话自动重启拿新 schema）；任务详情可编辑执行时段 / notBefore | C | P1 | TK-65、TK-103 |
| TK-103 任务执行时段（schedule）：窗口外不派、窗口结束通知暂停 | C | P1 | TK-88 |
| TK-89 左栏显示真实模型 | D | P1 | — |
| TK-90 D-1 也归档 | D | P2 | TK-78 |
| TK-91 讨论 Pin | D | P2 | TK-90 |
| TK-92 context 上限：官方模型默认 1M | D | P1 | TK-89 |
| TK-93 登录流程适配终端只读 | A | P1 | TK-87 |
| TK-94 docs：补记 TK-88、归档与 Pin | docs | P2 | — |
| TK-95 会话 context 上限，触达自动压缩 | D | P1 | TK-92 |
| TK-96 发布 v0.3.2（已取消，用户手动发布） | 发布 | P0 | — |
| TK-97 createProject 用例不走登录 shell | F | P0 | — |
| TK-98 有未完成任务时阻止空闲休眠 | A | P1 | — |
| TK-99 项目图标可用仓库内图片 | D | P2 | TK-84 |
| TK-100 watchdog 任务类告警不标 failed，条件解除自动清除 | A | P1 | — |
| TK-101 修复 TK-83：statusLine 改为 `true` 命令 | 性能 | P0 | TK-83 |
| TK-102 加固 sleepGuard 用例 | F | P1 | TK-98 |
| TK-104 task_update 单独改 / 清 notBefore | C | P1 | TK-88 |
| TK-105 发布并为 TK-79 启用执行时段 | 发布 | P1 | TK-103、TK-104 |
| TK-108 会话菜单"配置"（含 infra） | D | P1 | — |
| TK-109 Memory 页显示 Claude Code 自动 memory | D | P2 | TK-34 |
| TK-110 计划任务后端 | C | P1 | — |
| TK-111 左栏 scheduler 分组与详情 | D | P1 | TK-110 |
| TK-112 讨论"下一个问题"（⌘⇧↓） | D | P2 | — |
| TK-113 讨论卡片化排版 | D | P1 | — |
| TK-114 重启阻塞提示可定位输入框 | D | P1 | TK-52 |
| TK-115 删除过时的"重启全部会话"名单提示 | D | P1 | TK-64 |
| TK-116 终端按需 attach | 性能 | P1 | — |
| TK-117 固定代码签名身份 | 发布 | P1 | — |
| TK-118 修正 sign-mac.sh 注释 | 发布 | P2 | TK-117 |
| TK-119 scheduler 详情重排版 | D | P2 | TK-111 |
| TK-120 Monitor 后端 | C | P1 | — |
| TK-121 Monitor 界面 | D | P1 | TK-120 |
| TK-122 为 lupin 建 Monitor（已取消：用户自己建，D-10 第 5 题） | — | P2 | TK-120 |
| TK-123 讨论首尾默认展开，中间折叠 | D | P2 | TK-113 |
| TK-124 Monitor 改脚本须重新批准（D-11） | C | P0 | TK-120 |
| TK-125 会话休眠与自动唤醒 | A | P0 | — |
| TK-126 发布（v0.3.13；自动安装失败，v0.3.14 补上） | 发布 | P0 | TK-125 |
| TK-127 任务依赖 dependsOn，由 task-manager 管理 | C | P1 | — |
| TK-128 docs：补记 scheduler、monitor、休眠、依赖等 | docs | P2 | — |

### 任务索引（续，TK-129 起；状态截至 2026-11-19）

| 任务 | 优先级 | 依赖 | 状态 |
|---|---|---|---|
| TK-129 triage 转发后禁止回报；triage 重启默认开新会话；会话菜单增加"以新会话重启" | P1 | — | released |
| TK-130 任务详情增加留言（comments）：执行中的任务留言直接送给负责的 worker，worker 可回复 | P1 | — | released |
| TK-131 讨论的问题陈述（第一条）允许 agent 修改：须同时留言说明，保留历史版本供用户查看 | P1 | — | released |
| TK-132 修复：有任务在身的 worker 落后时，triage 永远轮不到空闲重启（StaleRestarter 的"triage 排最后"会饿死） | P1 | — | released |
| TK-133 项目空闲自动休眠：任务全部完成后主动停掉 agent，有消息、派单、合并时再按需唤醒 | P1 | — | released |
| TK-134 详情面板改到右栏左侧弹出，不遮挡右栏：可直接点选其他讨论或任务切换 | P1 | — | released |
| TK-135 防发错项目（一）：项目主题色 + 主入口输入框写明目标项目 | P1 | — | released |
| TK-136 防发错项目（二）：发送前检查是否提到其他已打开项目，命中时确认（可改发） | P1 | — | released |
| TK-137 防发错项目（三）：用户消息"移到其他项目"，原项目标记已移走并通知已转发的收件人作废 | P1 | — | released |
| TK-138 防发错项目（四）：triage 把关，明显不属于本项目的消息不转发，提示用户移过去 | P2 | TK-137 | released |
| TK-139 task-manager 调度不再逐轮向用户汇报：没派单的轮次静默，派单结果只记时间线 | P1 | — | released |
| TK-140 休眠收件人的待投递注入持久化，app 重启后不丢（含 TK-137 的消息作废通知） | P2 | — | released |
| TK-141 右栏 Workers 区块并入左栏 Worker 组：新增 worker 入口、详情/配置入口移到左栏 | P2 | — | released |
| TK-142 修复 yarn test 间歇失败：proper-lockfile 锁刷新在临时目录被删后抛未处理异常（ECOMPROMISED） | P1 | — | released |
| TK-143 Flagship 启动的会话禁用指定插件（默认禁用 cc-plugin-you-should-know），设置页可配置 | P1 | — | released |
| TK-144 Monitor 左栏行布局修正；未启动的 Monitor 点击直接打开详情；主入口信息流加"打开详情 / 批准"按钮 | P1 | — | released |
| TK-145 创建 Monitor health-monitor：监视 Flagship 运行情况，发现优化点后自动建任务，没把握的先问用户 | P2 | — | done |
| TK-146 暂停但保持执行中"的僵尸任务：提示词禁止这样暂停；watchdog 识别并交 task-manager 释放；长时间空闲的 worker 不再被它阻挡重启 | P1 | — | released |
| TK-147 主入口支持回复某条消息：引用原文，默认送给原消息的发送者 | P1 | — | released |
| TK-148 发送时已确认"就发本项目"的消息，triage 不再做防发错项目检查（同样跳过从别的项目移来的消息） | P1 | — | released |
| TK-149 scheduler 增加名字；@ 列表纳入 Monitor / scheduler，@ 它们时交给 architect 按需求调整 | P1 | — | released |
| TK-150 主入口输入框改为 Enter 换行、Cmd+Enter 发送，用户消息按 Markdown 渲染（与讨论回复框一致） | P2 | — | released |
| TK-151 重构：按领域拆分 src/main/appController.ts（3352 行冲突热点），AppController 只做组装，对外行为不变 | P2 | — | released |
| TK-152 主入口用户消息 Markdown 渲染保留单个换行（TK-150 跟进） | P2 | — | released |
| TK-153 watchdog 误报“任务已合入但仍在 review”：reviewer 正常合并与记录 merge_result 之间的几秒窗口被当成漏记，需加宽限期 | P2 | — | released |
| TK-154 全局快捷键：⌘E 聚焦主入口、⌘数字 打开讨论 / 任务、⌥⌘数字 打开 Monitor / scheduler、⌘B 成本面板，按住修饰键显示快捷键提示 | P2 | — | released |
| TK-155 ⌘⇧N 新建窗口后直接进入"新建项目"表单 | P2 | — | released |
| TK-156 按需唤醒：调度时不再唤醒全部闲置 worker，只在任务真正派给某个 worker 时唤醒它 | P1 | — | released |
| TK-157 修正 TK-154 违背 D-18 的两处：撤掉 ⌘B，恢复成本面板 ⌘⇧C；⌘数字编号包含 review 任务 | P1 | — | released |
| TK-158 TK-154 跟进：恢复 ⌘⇧C 成本面板（去掉 ⌘B），review 任务也参与 ⌘数字编号 | P2 | — | cancelled |
| TK-159 任务新增"挂起"状态（blocked）：等前置任务或待拍板的讨论，task-manager 不派；条件满足后自动解除 | P1 | — | released |
| TK-160 reviewer：明确违背已记录的用户决定时打回；worker 提交合并前重读任务进展记录和关联讨论 | P1 | — | released |
| TK-161 release.sh：上次失败遗留的同名发布分支自动清理后重试；发布前预检本机能否编译原生模块 | P2 | — | released |
| TK-162 reviewer.md：用户决定核对无违背时明确"commit 再进第 5 步 | P2 | — | released |
| TK-163 >- | P2 | — | released |
| TK-164 调度兜底提醒空转：状态不变时每 10 分钟重复注入，task-manager 一天向用户发 70+ 条“本次没有新派单” | P2 | — | released |
| TK-165 守护进程在内存不足时提前回收空闲会话（空闲 8–41 分钟），被误判为“意外离线”，不会自动唤醒 | P2 | — | released |
| TK-166 巡检“任务已合入但仍在 review”在多仓库项目里误报：只检查根仓库，没看嵌套子仓库 | P2 | — | released |
| TK-167 终端花屏：快照改为保存屏幕状态（序列化），不再回放原始输出；休眠或已结束的会话显示最后画面并标明状态 | P1 | — | released |
| TK-168 讨论回复框与任务留言框支持粘贴图片（复用主入口的附件实现） | P2 | — | released |
| TK-169 快捷键提示优化：⌘E 提示放左栏主入口；按修饰键只显示对应提示；提示字体加大 | P2 | — | released |
| TK-170 ⌘? 打开完整快捷键列表 | P2 | — | released |
| TK-171 修正 TK-169：按下 ⌘ / ⌥ / ⌃ 任一修饰键时显示全部快捷键提示（TK-169 误做成只显示相关提示） | P1 | — | released |
| TK-172 主入口发送按钮改为竖排：与输入框同高，项目图标在上、"发送 ⌘↩"在下 | P2 | — | released |
| TK-173 修复 ⌘? 没反应：不只依赖帮助菜单的快捷键，主进程直接拦截 ⇧⌘/ 打开快捷键列表 | P1 | — | released |
| TK-174 快捷键列表改用 ⌘/ 打开（替换 ⌘?） | P1 | TK-173 | released |
| TK-175 快捷键提示：按下修饰键立即显示（200ms 淡入），提示改为浮层，不挤占原有布局 | P2 | — | released |
| TK-176 主入口发送按钮上的项目图标加大（24px → 32px 左右） | P2 | — | released |
| TK-177 防发错项目确认框支持快捷键：Enter 改发到推荐项目，Esc 不转发（仍发本项目） | P2 | — | released |
| TK-178 防发错项目：记录每次确认结果（misdirect_check 事件），供 health-monitor 分析误报 | P2 | TK-177 | released |
| TK-179 health-monitor 纳入防发错误报（misdirect_check / send_anyway）并补充分析规则 | P2 | — | done |
| TK-180 ⌃数字 在已启动的项目之间切换（按启动顺序编号），左上角项目菜单显示快捷键提示 | P2 | — | released |
| TK-181 只改前端的发布走热更新：只构建 renderer、各窗口 reload，不打包不重启 app（D-24） | P1 | — | in_progress |
| TK-182 Roadmap 阶段（一）后端：阶段存储与 MCP 工具、任务 phase 字段、按阶段调度、阶段完成检测与小结统计、提示词 | P1 | — | in_progress |
| TK-183 Roadmap 阶段（二）界面：右栏任务按阶段分组、Roadmap 面板（阶段列表 + 进度 + 小结）、任务详情的阶段字段 | P1 | TK-182 | blocked |
| TK-184 docs: 补记 Roadmap 阶段功能需求（D-22），以及热更新（D-24）、防发错记录（D-23） | P2 | — | in_progress |

### 任务索引（续，TK-185 起；状态截至 2026-11-20 P-2 收尾）

| 任务 | 优先级 | 阶段 | 依赖 | 状态 |
|---|---|---|---|---|
| TK-185 主入口发送按钮也用项目主题色 | P1 | — | — | released |
| TK-186 ⌃数字 项目编号改为按显示名字母序（不再按启动顺序） | P2 | — | — | released |
| TK-187 端到端冒烟测试：Playwright + Electron 覆盖关键界面流程，截图存档，接入 reviewer 合并检查 | P1 | P-2 | — | released |
| TK-188 本地 pre-commit 钩子跑 lint + typecheck；reviewer 对界面任务要求 e2e / 截图证据（先提醒，e2e 接入后打回） | P2 | P-2 | TK-187 | merged |
| TK-189 GLM 预置 profile 模板：一键配置（可从 coser profile 导入）、密钥写入 .env.local、模型映射与 context 上限预填、"测试连接" | P1 | P-1 | — | released |
| TK-190 GLM 兼容性实测：让一个通用 worker 切到 GLM，逐项验证并修复（启动 / 自检 / MCP / 休眠唤醒 / compact / context / 模型显示） | P1 | — | TK-198 | todo |
| TK-191 成本统计支持 GLM（按量计费）：内置 glm 型号价格，成本面板区分官方 Claude 与 GLM；可选显示智谱余额与低余额提醒 | P2 | P-1 | — | released |
| TK-192 会话配置直接选"官方 Claude / GLM"，左栏标出使用第三方模型的会话 | P2 | P-1 | TK-189 | released |
| TK-193 修复：空闲自动重启（StaleRestarter）后会话没起来却记为"已自动重启"；意外离线的受管会话自动拉起（带退避与上限） | P1 | — | — | released |
| TK-194 右栏任务区重排：待发布 / 已完成移到所有阶段之后；活动阶段默认展开；挂起任务排在组末并加明显的挂起标识 | P2 | — | — | released |
| TK-195 巡检“命令长时间运行”误报语言服务器：排除名单补充 lsp / jdtls 类常驻进程，同一进程不再每 30 分钟重复报 | P2 | — | — | released |
| TK-196 主入口输入框获得焦点时关闭已打开的详情面板 | P2 | — | — | released |
| TK-197 环境自检误报：清除名单新增变量后，恢复的会话沿用旧检查命令漏报这些变量，被判为“环境自检不一致” | P2 | — | — | released |
| TK-198 密钥存储迁移到 safeStorage（废弃 .env.local）+ 设置页补充：模型配置"测试连通"、context 上限、价格表（D-31） | P1 | P-1 | — | released |
| TK-199 设置页重新设计：分区导航 + 搜索，按用途重组设置项，长说明收进提示（用 frontend-design 技能） | P2 | P-1 | TK-198 | released |
| TK-200 右栏任务列表重新设计：任务条目两行化、状态与执行者合并显示、组内按状态排序、统一分组样式（用 frontend-design 技能） | P2 | — | — | released |
| TK-201 docs: 新增任务分配设计 dispatch.md（D-32），并标注被废弃的旧规则 | P1 | — | — | released |
| TK-202 两个项目共用同一仓库时任务分支同名互相覆盖（lupin / lupin-multiple-user 的 TK-15 都是 task/TK-15-item），巡检随之误报“已合并任务不在主工作分支” | P1 | — | — | released |
| TK-203 任务分配重构（一）后端：app 规则派单引擎、模型档位、任务复杂度/确定性/expedite、预留名额、task_escalate，废弃 taskFilter / 指定执行者 / task-manager 派单（D-32） | P1 | — | TK-201 | released |
| TK-204 任务分配重构（二）界面：任务复杂度/确定性/expedite 编辑、等待原因显示、worker 档位配置，移除指定执行者与取任务范围界面（D-32） | P1 | — | TK-203、TK-200 | released |
| TK-205 修复测试偶发失败：sessionManager.test.ts「TK-193 verifyStarted」清理临时目录时报 ENOTEMPTY | P2 | — | — | released |
| TK-206 安全修复：profile“密钥变量”框误填 KEY=value 时会回显明文 token，保存后还会把 token 当变量名写进 settings.json；新建 profile 时支持直接填密钥值 | P1 | — | — | released |
| TK-207 修复：保存 GLM profile 报“参数 patch 不合法：Unrecognized key: contextWindow”——IPC 设置补丁 schema 漏了 contextWindow / costPrices | P1 | — | — | released |
| TK-208 task_create / task_update 传 worker 参数时被静默忽略：应返回提示“指定执行者已废弃（D-32）” | P2 | — | — | released |
| TK-209 项目的关闭、归档与删除（E1）：停会话、移出列表、归档隐藏、删除数据；删除 worktree / 分支需逐项确认 | P1 | P-3 | — | todo |
| TK-210 打磨"对已有仓库新建项目"流程（E2）：仓库校验、主工作分支不存在时的处理、.gitignore / CLAUDE.md 检查与一键补全 | P1 | P-3 | — | in_progress |
| TK-211 跨项目总览：一个窗口里汇总所有项目的待回答讨论、执行中任务与异常，一键跳转 | P1 | P-3 | — | todo |
| TK-212 主入口时间线：搜索、按会话 / 事件类型过滤、跳到未读、分页加载（D1） | P1 | P-4 | — | todo |
| TK-213 任务详情显示分支改动摘要（diff stat）与合并提交（D2） | P2 | P-4 | — | todo |
| TK-214 分发（F3）：Apple 公证与 Intel / universal 构建，另一台 Mac 下载即可运行 | P2 | P-5 | — | todo |
| TK-215 临时禁用 worker：禁用后不再接受派单，手上任务做完后下线；不自动拉起，可设自动恢复时间 | P1 | — | — | released |
| TK-216 docs: roadmap.md 补记 P-1 阶段小结，任务索引补到 TK-215 | P2 | — | — | released |
| TK-217 新增 / 修改 worker 的模型下拉框加入“用过的自定义模型” | P2 | — | — | released |
| TK-218 修改 worker 的模型 / Model Provider 后，下一次启动（自动重启、唤醒、拉起、手动重启）以新会话启动，丢弃旧上下文，确保新模型生效 | P1 | — | — | released |
| TK-219 模型预设加入 fable：worker / Monitor 的模型下拉框可直接选 fable | P2 | — | — | released |
| TK-220 发布/安装时未找到签名证书要在界面提醒用户（目前只写日志） | P2 | — | — | released |
| TK-221 修复：成本统计的受管会话名单是建索引时的快照，运行中新增的 worker（如 worker-glm）成本永远统计不到 | P2 | — | — | released |
| TK-222 左栏项目名称处显示快捷键提示（⌃n 切换项目） | P1 | — | — | released |
| TK-223 待讨论问题的选择题以表单展示（单选 / 多选），点选作答 | P1 | — | — | released |
| TK-224 token 限额自动处理：达到限额的会话挂起休眠，重置时自动拉起并继续未完成任务 | P1 | — | TK-215 | released |
| TK-225 讨论支持图片：agent 可附图、正文 markdown 图片内联显示、mermaid 图渲染 | P1 | — | — | released |
| TK-226 修复 sign-mac.sh 在 macOS bash 3.2 下空数组报错，导致证书已存在仍回退 ad-hoc 签名 | P1 | — | — | released |
| TK-227 app 启动提速：不在启动时恢复休眠会话，加载界面不等会话逐个启动；记录启动各阶段耗时 | P1 | — | — | merged |
| TK-228 发布后自动更新不重复跑检查：同一提交已由 release.sh 验证过时，install 跳过 lint / typecheck / test | P1 | — | — | merged |
| TK-229 docs: roadmap.md 补记 P-2 阶段小结，任务索引补到 TK-228 | P2 | — | — | released |

### 任务索引（续，TK-230 起；状态截至 2026-11-21 P-4 收尾）

| 任务 | 优先级 | 阶段 | 依赖 | 状态 |
|---|---|---|---|---|
| TK-230 主入口 @ 支持讨论 / 任务 / roadmap 阶段：等同于在其详情面板里发言 | P1 | — | — | released |
| TK-231 阶段建好但任务没归属时没有任何提示：phase_create / phase_update 支持批量归属任务，提示词与界面补上"空阶段"提醒 | P2 | — | — | released |
| TK-232 e2e：新建项目预检面板用例（逐项 ✓/⚠/✗、一键补全、✗ 阻止创建） | P2 | — | — | released |
| TK-233 Roadmap 面板：阶段"完成后自动进入下一阶段"开关 + 输入框（用户在面板里驱动 architect 修改阶段） | P1 | — | TK-231、TK-230 | released |
| TK-234 修复：appController.test.ts 两个执行时段用例在 18:00–09:00 稳定失败（派单引擎用真实时钟抢先派单） | P0 | — | — | released |
| TK-235 修复测试依赖真实时钟：appController.test.ts 的执行时段 / notBefore 两个用例在本机 18:00–09:00 之间必然失败 | P1 | — | — | released |
| TK-236 发布：TK-233 合并后立即用 release.sh 发布 | P1 | — | — | done |
| TK-237 architect.md：自动进入下一阶段时目标未达成，能建任务补上的直接在本阶段加任务，只有必须用户确认的才发讨论 | P1 | — | TK-233 | released |
| TK-238 e2e 偶发失败：main-entry.spec.ts「@ 讨论后发送」15s 内等不到时间线用户气泡，级联导致后续 3 个用例失败 | P2 | — | — | cancelled |
| TK-239 任务留言写到一半任务进入 review 后，输入框消失但草稿仍阻塞重启且无法清除 | P1 | — | — | released |
| TK-240 e2e 稳定性：main-entry.spec 首次运行全过，连续重跑时 4 个用例间歇失败（发送后用户气泡 15 秒内不出现，后续用例跟着失败） | P1 | — | — | released |
| TK-241 主入口用户消息的分诊转发标记固定靠最右 | P1 | — | — | released |
| TK-242 文档：dispatch.md 改为任务 5 级 × worker H/M/L（D-40） | P1 | — | — | released |
| TK-243 派单改为任务 level 1–5 × worker H/M/L（后端 + 提示词，D-40） | P1 | — | — | released |
| TK-244 界面：任务 level 1–5 与 worker H/M/L 展示和编辑（D-40） | P1 | — | TK-243 | released |
| TK-245 worker 按需拉起 + 新项目默认 1H/2M/1L（D-40） | P1 | — | — | released |
| TK-246 文档：dispatch.md 中 M 档挑选顺序改为只看优先级与创建时间（D-40 更正） | P1 | — | — | released |
| TK-247 修复 appController.test.ts「执行时段 / notBefore（TK-106）」用例的派单竞态 flake | P1 | — | — | released |
| TK-248 P-3 退出验证：用全新的已有仓库从零建项目，全程无需手工修复（e2e） | P1 | P-3 | TK-240 | released |
| TK-249 讨论表单的建议选项不再显示为默认选中（多张表单的单选 name 冲突） | P1 | — | — | released |
| TK-250 发布：P-3 上线（TK-209 / TK-211 等），用户在 D-41 要求立即发布 | P1 | — | — | done |
| TK-251 替换 app 图标为扁平化方案 A（D-42） | P1 | — | — | released |
| TK-252 跨项目总览改为独立窗口 | P1 | — | — | released |
| TK-253 左上角切换项目：项目没在任何窗口打开时，新开窗口打开 | P1 | — | — | released |
| TK-254 新建项目预检：「去信任」按钮在内置终端拉起 claude 完成仓库信任（D-43 方案 A） | P1 | P-3 | TK-248 | merged |
| TK-255 所有输入框：Enter 发送；Shift+Enter 换行后进入多行模式（Enter 换行、⌘Enter 发送）；发送按钮显示按键提示 | P0 | — | — | merged |
| TK-256 巡检把系统休眠时间算进时长：休眠中的 DarkWake 和刚唤醒时误报“命令长时间运行 / 合并超时 / 启动失败” | P2 | — | — | merged |
| TK-257 docs: roadmap.md 补记 P-3 阶段小结，任务索引补到 TK-256 | P2 | — | — | merged |
| TK-258 总览窗口：每个项目显示 Roadmap 进度条（阶段节点 + 当前完成进度） | P1 | — | — | 已合入 develop @ v0.3.57 |
| TK-259 性能：主入口时间线 groupTimeline 在 2 万条事件时 253ms 且增长快于线性 | P2 | — | — | 已合入 develop @ v0.3.57 |
| TK-260 docs: roadmap.md 补记 P-4 阶段小结，任务索引补到最新 | P2 | — | — | 已合入 develop @ v0.3.57 |

### 任务索引（续，TK-261 起；旧看板，按 develop 提交记录整理，v0.3.57）

看板重置后优先级、阶段归属与依赖查不到了，这里只列提交记录能确认的内容。「已合入」= 任务分支已合并进 develop 并包含在 v0.3.57 中。纯修复类（fix / test / chore）只列标题，不展开。

| 任务 | 内容 | 相关 | 状态 |
|---|---|---|---|
| TK-261 | 签名优先使用 Apple Development 证书（带 Team ID），根治更新后反复弹钥匙串密码 | 发布 | 已合入 |
| TK-262 | 时间线工具栏压成一行，类型 / 会话过滤改为下拉按钮 | 界面 | 已合入 |
| TK-263 | 派单挑选顺序改为便宜优先（L → M → H，同档按模型单价），派发记录注明比谁便宜 | [dispatch.md](dispatch.md) | 已合入 |
| TK-264 | docs：手机远程查看与干预的需求与协议 | D-48 | 已合入 |
| TK-265 | 手机远程中继 `relay/server.mjs`（零依赖 Node 单文件，FC Web 函数 + OSS） | D-48 | 已合入 |
| TK-266 | Claude 5 小时 / 周额度读取框架与总览额度行；额度 OAuth provider（读 Claude Code 凭据调 `/api/oauth/usage`） | D-49 | 已合入 |
| TK-267 | 电脑端 RemoteService：配对二维码、加密快照上传、指令执行与审计、设置页「手机远程」 | D-48 | 已合入 |
| TK-268 | 手机远程网页 PWA（`mobile/`）：配对、端到端加密、首页 / 项目页、回答 / 消息 / 会话操作 | D-48 | 已合入 |
| TK-269 | 手机远程中继费用估算（阿里云 FC + OSS，约 8 元 / 月） | D-48 | 已合入 |
| TK-270 | 自动更新安装后刷新 macOS 图标缓存 | 发布 | 已合入 |
| TK-271 | 快照接入 Claude 额度，核对并修正 PWA 对接约定 | D-48 | 已合入 |
| TK-272 | docs：中继改为阿里云 FC 大陆 + 备案域名 + OSS + 10 秒短轮询 | D-48 | 已合入 |
| TK-273 | 修复：reviewer 合并进行中不再报「任务久未合并」 | 巡检 | 已合入 |
| TK-274 | 测试：执行时段用例手动派单被派单引擎按注入时钟收回的竞态 | 测试 | 已合入 |
| TK-275 | 修复：额度期间被跳过的唤醒登记为重置后唤醒；watchdog 兜底唤醒休眠 reviewer | 会话 | 已合入 |
| TK-276 | 修复：切换 Model Provider 后清掉旧 provider 的限额徽标 | 会话 | 已合入 |
| TK-277 | 提交记录里没有 | — | 未知 |
| TK-278 | 模型 Profile：全局多组模型配置 + 项目引用 + 会话槽位绑定 | D-51，[model-profiles.md](model-profiles.md) | 已合入 |
| TK-279 | 提问表单「其他」改为带选择框的选项行，输入时自动选中 | 界面 | 已合入 |
| TK-280 | 提交记录里没有 | — | 未知 |
| TK-281 | 修复：巡检不再把 npx 安装的 MCP 服务器与 `<defunct>` 僵尸进程报为长时间运行 | 巡检 | 已合入 |
| TK-282 | 重组 agent / Monitor / scheduler 右键菜单与设置界面 | D-52 | 已合入 |
| TK-283 | 挂起条件部分满足时追加进展说明，界面逐条显示满足状态 | 任务 | 已合入 |
| TK-284 | 设置页改分页，模型页重组为 Model Provider 卡片 + Model Profile 标签 | 设置 | 已合入 |
| TK-285 | env profile 全面改名为 Model Provider，含数据迁移与 MCP 参数别名 | D-53 | 已合入 |
| TK-286 | 输入框首次切入多行模式时浮动提示，可选不再显示 | 界面 | 已合入 |
| TK-287 | 讨论详情支持 ⇧⌘↑ 切换到上一个待回答的讨论 | 界面 | 已合入 |
| TK-288 | 会话跟随 Profile 槽位时只选槽位，槽位 modelProvider 必填，无法解析回退默认模型；表单显示实际生效的模型与 Model Provider | D-51 | 已合入 |
| TK-289 | docs(prompt)：architect 每次建任务后用 `message_to_user` 回报 | 提示词 | 已合入 |
| TK-290 | worker 编号 W-n 与显示名：共享模型、迁移、MCP 输出与解析、`worker_rename` | D-56，[worker-identity.md](worker-identity.md) | 已合入 |
| TK-291 | 界面显示 worker 显示名与 W-n、新增 worker 自动命名预览、`@W-n` 识别 | D-56 | 已合入 |
| TK-292 | 修复：「会话」分区按角色名查配置导致新增表单崩溃、开发模式会话名不一致 | 界面 | 已合入 |
| TK-293 | watcher 全面改名 Monitor，编号 M-n，显示名项目内唯一，数据迁移 | [worker-identity.md](worker-identity.md) | 已合入 |
| TK-294 | @ 列表统一「显示名 (编号) - 描述」，输入框标签、提交为 `@编号`、时间线按当前显示名渲染 | D-56 | 已合入 |
| TK-295 | 用户开始输入时预唤醒休眠的 triage / architect / task-manager | 会话 | 已合入 |
| TK-296 | triage 限额时用户输入排队落盘、限额休眠后重新入队、重置后按序补送；排队中显示排队气泡 | 分诊 | 已合入 |
| TK-297 | 讨论问题陈述「历史版本」改版为修改记录：倒序时间线、前后两版高亮差异 | 讨论 | 已合入 |
| TK-298 | 新建项目不再逐个选会话模型，选一个模型 Profile 并让所有会话绑定对应槽位 | [model-profiles.md](model-profiles.md) | 已合入 |
| TK-299 | 左栏「＋ 新项目」在已打开项目的窗口中改为新开窗口进入新建表单 | 多窗口 | 已合入 |
| TK-300 | 分诊纠错：triage 区分看板查询与业务问题，新增 `input_handoff` 转交工具 | 分诊 | 已合入 |
| TK-301 | 主入口右键菜单：全窗口原生编辑菜单（含拼写建议）、时间线消息操作菜单、PopMenu 方向键导航 | 界面 | 已合入 |
| TK-302 | 讨论、任务详情与右栏列表支持右键菜单 | D-52 | 已合入 |
| TK-303 | 关窗后项目在后台继续运行；停止项目并关闭窗口；总览显示后台项目 | D-57 | 已合入 |
| TK-304 | Monitor / scheduler 设置页概览显示由它创建的任务列表 | 界面 | 已合入 |
| TK-305 | 修复：左栏主入口行去掉异常会话数 / 待决策讨论数徽标 | 界面 | 已合入 |
| TK-306 | 讨论已读状态：主进程持久化、组头数字只计未读、打开自动已读、右键标为已读 / 未读 | 讨论 | 已合入 |
| TK-307 | e2e：启动 Electron 时禁用 macOS 窗口状态恢复，退出先 SIGTERM 再 SIGKILL | 测试 | 已合入 |
| TK-308 | 执行中任务的负责人闲置 / 休眠时自动催办与升级，防止长程任务无声停摆 | [dispatch.md](dispatch.md) | 已合入 |
| TK-309 | scheduler 合并「创建的任务」与「运行记录」 | 界面 | 已合入 |
| TK-310 | 提交记录里没有 | — | 未知 |
| TK-311 | 总览的项目标题可点击，打开或切换到项目窗口 | 总览 | 已合入 |
| TK-312 | 总览改为过渡窗口，切换到项目窗口时自动关闭 | 总览 | 已合入 |
| TK-313 | 发布脚本推送 main 与 tag 到全部 remote，按远端汇总结果 | D-58 | 已合入 |
| TK-314 | 维护：合并 `github/main` 到任务分支（D-58） | 发布 | 已合入 |
| TK-315 | 提交记录里没有 | — | 未知 |
| TK-316 | 左栏 Monitor 状态文案改为监听中 / 处理中 / 未运行 | Monitor | 已合入 |
| TK-317 | 成本面板按 10 分钟统计的实时等效金额曲线，每分钟统计并入库 | 成本 | 已合入 |
| TK-318 | 成本面板改为过渡窗口，切换到任一项目窗口时自动关闭 | 成本 | 已合入 |
| TK-319 | 「＋ 新项目」按钮显示 ⇧⌘N 快捷键提示 | 界面 | 已合入 |
| TK-320 | ⌘P 全局搜索（任务 / 讨论 / agent / Monitor / scheduler / 阶段） | D-59 | 已合入 |
| TK-321 | 修复：左栏 WORKER / INFRA 分组标题去掉忙碌黄点 | 界面 | 已合入 |
| TK-322 | Esc 收起详情面板后按视图安排焦点，只读终端 Esc 回主入口，干预中 ⌃C 结束干预 | 界面 | 已合入 |
| TK-323 | 把 `.claude/worktrees` 加入 .gitignore | 仓库 | 已合入 |
| TK-324 | 所有会话启动配置禁用 EnterWorktree / ExitWorktree，公共提示词同步禁止 | 会话 | 已合入 |
| TK-325 | 修复：环境自检与模型一致性检查改用 Profile 解析后的有效配置 | 会话 | 已合入 |
| TK-326 | 性能：成本扫描记录非受管 transcript 偏移，查询共用同一次扫描 | 成本 | 已合入 |
| TK-327 | 设置页模型页重构（Provider 卡片 / 键值表格 / Profile 槽位表），生效时机注记 | 设置 | 已合入 |
| TK-328 | 项目设置页改为分区导航 + 固定保存栏 + 独立危险操作区；抽出 settingsKit 共享外壳 | 设置 | 已合入 |
| TK-329 | 会话 / Monitor「模型与运行」表单：当前生效摘要卡、保存按钮与未保存 / 已保存状态 | 设置 | 已合入 |
| TK-330 | 性能：事件日志增量读取，append / list 不再每次整文件读取与解析 | 存储 | 已合入 |
| TK-331 | 后台项目无事可做自动关闭；总览后台项目只列运行中的组件 | D-57 | 已合入 |


### 用户新增需求的设计决定（2026-11-13，设计方定，用户可推翻）

- architect 归 worker 组（第一个 worker）；infra 组为 triage、reviewer、task-manager、worker-manager。
- task-manager 默认模型 haiku，cwd 为主仓库（只读）；只做看板简单操作，不拆任务、不写代码/文档、不做 git 操作。
- `task_update` 新增 `priority`、`title` 参数；变更写入进展记录。
- 已有项目打开时缺少 task-manager 则自动补入配置（TK-64 之后提示词不含名单，其他会话无需重启，TK-115）。
- **发布模型**（D-2 定）：`develop` 是集成分支，`main` 是发布分支。发布只用 `scripts/release.sh [patch|minor|major]`（TK-23）：从 `main` 建 `release/v<版本>` → 合并 `develop` → 升级 `package.json` 版本号并提交 → install / lint / typecheck / test / build 全部通过 → `main` 快进到发布分支并打本地 tag。develop 只被快进、绝不产生新提交（TK-85）：发布分支合并 develop 得到合并提交 M 后立即把 develop 快进到 M（发布期间新合并的任务建立在 M 之上，不分叉）；main 快进并打 tag 后再把 develop 快进到 main，使 develop == main。develop 不是祖先（发布期间有新提交）、集成目录不干净或正在合并时不动 develop，只提示（发布仍成功）；同步期间创建 `.git/flagship-release.lock`，reviewer 见到则暂缓合并；`--no-sync-develop` 可跳过。**推送（TK-86）**：发布成功后脚本推送 `main:main` 与版本 tag 到 `git remote` 列出的全部远端（TK-313；按名字排序逐个推，某个远端失败不影响其他；`--remote` 可重复、只推指定的远端，不存在则发布前报错；`FLAGSHIP_PUSH_REMOTES` 列出每个远端的结果），这是仓库里唯一被授权的 push——不强推、不推 develop；某远端 main 不是祖先时该远端拒绝并报错；推送失败不回滚本地发布，退出码 3 并逐个远端提示重试；`--no-push` / `FLAGSHIP_RELEASE_PUSH=0` 跳过。agent 其余场景永不 push。界面一键发布（TK-20）调用该脚本，完成提示显示 develop 同步结果与推送状态。
- **"热加载"的实现方式**（D-2 定）：打包版无法热替换主进程，因此采用"自动构建 + 安装 + 重启"（TK-19）。agent 会话由 `claude --bg` 托管，不受影响；窗口和项目由 `openProjects` 恢复。安装前在构建目录跑检查，失败不装、不重试；安装前备份 `.Flagship.app.prev`；新版 90 秒内未写 `launch-ok` 则自动回滚。**重启时机**：任一窗口的任一输入框有未提交内容、或有进行中的提交时不重启，并在输入框上方提示；全部干净后才重启。终端输入属于 claude 会话，不纳入判定。
- **worker 名字与专长**（TK-16）：名字即角色名（会话名 `<slug>-<名字>`），创建后不可改；`SessionConfig.kind='worker'` 标识 worker（旧的 `worker-N` 自动推断）；`taskFilter`（markdown）限定取任务范围，可修改，会话重启后生效。**（taskFilter 已由 [dispatch.md](dispatch.md) / D-32 废弃）**
- **任务指定执行者**（TK-17）：任务可选字段 `worker`；指定后只有该 worker 能 `task_claim`；由 architect 按专长指定，或由 task-manager 按用户指令指定。**（已由 [dispatch.md](dispatch.md) / D-32 废弃）**
- **@ 指名**（TK-29）：仍经 triage，不由 app 直接注入目标会话（避免往忙碌终端插字、保留转发记录）。app 解析 `@角色` 后以 `[to: ...]` 标记交给 triage，triage 原样转发、不做判断。
- **知会与提问分离**（TK-30）：`message_to_user` 只进时间线；`question_to_user` 自动新建 needs-user 讨论并在时间线显示提问卡片。凡需要用户回答的，一律走讨论。
- **agent memory**（TK-34）：按角色存于 `<dataDir>/projects/<slug>/memory/<role>.md`，不入仓库；只记持久性指令与约定；启动时注入提示词，用户在界面修改后通知该会话重读。
- **task-manager 例行走查**（TK-33）：由 app 定时注入走查事件（默认 30 分钟，看板无变化不发）；发现冲突交 architect 裁决，task-manager 不改任务。
- **`done` 状态**（TK-35）：仅用于从未进入 review 的无分支任务（发布、导入、调研等）。
