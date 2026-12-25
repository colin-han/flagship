# Flagship 完善路线（MVP0 之后）

> 关联讨论：`D-1 requirement`。本文是"完善这个项目"这一目标的展开，随 D-1 的结论持续更新。
> 总体愿景见 [overview.md](overview.md)；MVP0 设计见 `docs/superpowers/specs/2026-11-13-flagship-mvp0-design.md`。
> 标注 **[待定]** 的条目依赖 D-1 中的问题答复；**[建议]** 为 architect 的默认提议，用户可推翻。

> **看板重置说明（2026-11-29）**：项目的看板数据在 2026-11-29 被重置，之前约 330 个任务、59 个讨论和各阶段（P-1 ~ P-6）的看板记录都不在了，本目录的文档成为需求与决定的唯一记录。**本文及各需求文档里的 TK-n / D-n / P-n 默认指重置前旧看板的编号**；重置后的新看板从 TK-1 / D-1 重新计数，引用新看板的对象时写明「新看板」。第 4 节里标注「据提交记录补记」的条目，只有提交记录可查，原讨论正文已丢失。

## 1. 现状（2026-11-13，develop @ 520f91d）

MVP0 已实现并在用自身驱动开发：

| 模块 | 现状 |
|---|---|
| 存储 | ProjectStore（JSON）、BoardStore（讨论/任务 markdown + frontmatter）、EventLog（项目的 `timeline.db`，TK-559 起；讨论记录和任务留言也在里面），原子写入 + 文件锁 |
| 会话 | `claude --bg` 托管四个会话（triage / architect / worker-1 / reviewer），`claude agents --json` 轮询忙闲，`claude attach` + node-pty 挂载终端；Model Provider 经 `--settings env` 注入并做启动自检 |
| MCP | 本地 HTTP MCP 服务：讨论、任务、合并、`post_to_user`、`project_info`、`session_hello`、`route_note`、`guide(topic?)`（低频长流程按需读取，D-83） |
| 编排 | 新项目表单 → worktree → 信任预置 → D-1 → 启动会话；triageBridge 把主入口输入注入 triage；讨论回复由 app 直接投递给订阅者（D-84 q1，见 discussions.md §3.4） |
| 界面 | 左栏会话列表、中栏主入口时间线 / 终端、右栏页签「看板（讨论 + 任务）/ Git / 文件」（本机看板 TK-31；Workers 已并入左栏 Worker 组，TK-141）；页签栏与收起按钮固定在右栏顶部，页签快捷键 ⇧⌘B / ⇧⌘G / ⇧⌘F：已在该页签时收起右栏（同 ⌘K），否则展开右栏并切到该页签，输入框 / 终端聚焦时也生效（TK-512，登记在 `src/shared/shortcutRegistry.ts`）+ 详情抽屉 |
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

截至 2026-12-03 仍在等用户答复的讨论：D-36（worker 状态机重新设计）、D-70（仓库目录 / 主工作目录 / 发布脚本模型的 4 个细节）、D-72（slides 大纲）、D-74（讨论入库方案）。其中 D-72、D-74 已于 12-03 当天定论，见下方结论索引。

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
| 2 | 嵌套仓库支持（demo-workspace） | 设计讨论 D-4 |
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

### D-23（2026-11-19，防发错项目的确认记录；**2026-12-03 已下线，TK-392**）

> 用户 2026-12-03 要求摘除“信息发错 project”的诊断和确认：发送前检查与确认框、triage 把关、`misdirect_log`、`misdirect_check` 事件、项目「匹配词」（keywords）全部移除；保留「移到其他项目…」、`input_move`、`project_peers`、项目主题色与输入框上的目标项目。旧事件仍留在 events.jsonl 里（时间线不显示），旧 project.json 的 keywords 读取时忽略。以下为历史记录。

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

### P-5 分发（已归档，2026-12-01 用户在 D-1 决定）

- 阶段内唯一的计划任务 TK-214（Apple 公证 + Intel / universal）已取消：用户在 D-46 以“目前缺乏条件”（缺 Developer ID 证书、公证凭据与验证用的 Mac）暂停，之后取消；签名问题改由 TK-261（Apple Development 证书，D-47）根治，打包架构跟随本机 CPU 由 TK-314 带入。
- P-5 期间插入的 7 项（TK-258~TK-264）均已发布，实际承担的是 P-4 遗留与 P-6 的准备工作。
- P-5 退出标准（另一台 Mac 下载即可运行、不被 Gatekeeper 拦截）未达成。用户决定归档 P-5，等条件具备时再新建阶段。

### P-6 手机远程查看与干预阶段小结（2026-11-21 ~ 12-01，用户在 D-1 确认结束）

> 手机远程功能已于 2026-12 移除（代码、中继与规格文档均已删除），以下仅为历史记录。

- **计划内 7/7 已收尾**：TK-264 / TK-272 规格（mobile.md，阿里云 FC 大陆 + 备案域名 + 10 秒短轮询），TK-265 中继 relay/，TK-266 Claude 5 小时 / 周额度读取，TK-267 电脑端 RemoteService（配对、加密快照、指令执行与审计），TK-268 手机 PWA，TK-269 费用调研，TK-271 快照接入额度。
- **计划外 70 项，占 91%**：主要是模型 Profile / Model Provider / 智能 Profile、W-n / M-n 编号、后台运行与过渡窗口、⌘P 搜索、右键菜单、`/` skill、Artifact 等用户新需求（见下方结论与任务索引）。
- **退出标准**：功能项均有实现；最后一条「在用户自己的服务器和 Android 手机上走通一次（用户确认）」，用户在 D-1 决定不再做真机验证，直接结束阶段。
- **观察**：计划外占比从 P-3 起持续 ≥ 80%，P-6 达到 91%。
- **之后**：用户在 D-1 决定 P-6 之后**不再设阶段**，按需求逐个走随时通道。

### D-1 追问（2026-12-01，用户答复）

- P-6：不做真机验证，直接结束（已标为 done，并写了阶段小结）。
- P-6 之后：不设阶段，继续走随时通道，按需求逐个做。
- P-5：归档，等条件具备时再新建。
- D-36 worker 状态机重构：要做，但用户先在 D-36 逐题回答，再拆任务。
- 暂无新的痛点。

### D-46 ~ D-64 结论索引（2026-11-21 ~ 12-01）

| 讨论 | 结论 | 落地 |
|---|---|---|
| D-46 分发凭据 | 缺证书、公证凭据与验证用 Mac，用户决定暂停 | TK-214 暂停后取消 |
| D-47 每次更新弹钥匙串密码 | 根因是自签名证书无 Team ID，改用 Apple Development 证书（方案 A） | TK-261 |
| D-48 手机查看与干预 | 中继只存密文；阿里云 FC 大陆 + 备案域名，10 秒短轮询；（功能已于 2026-12 移除） | TK-264~272（P-6） |
| D-49 额度显示 | 允许读取 Claude Code 登录凭据以查询 5 小时 / 周额度，取不到时显示原因 | TK-266 / TK-271 |
| D-50 P-6 已完成？ | 用户未答复即被定论；12-01 在 D-1 确认结束 P-6 | — |
| D-51 模型 Profile | 全局 Profile + 项目引用 + 会话槽位绑定；规格见 [model-profiles.md](model-profiles.md) | TK-277 / 278 / 280 / 288 / 298 |
| D-52 右键菜单与配置界面 | 重组 agent / watcher / scheduler 的右键菜单与设置 | TK-282 |
| D-53 设置页分页 | 设置页分页；env profile 全面改名 Model Provider（含数据迁移） | TK-284 / 285 |
| D-54 / D-55 槽位绑定 | 绑定前确认的细节与涉及的项目 | TK-278 / 288 |
| D-56 Worker 编号 | W-n 编号 + 显示名 + 自动命名；规格见 [worker-identity.md](worker-identity.md) | TK-290 / 291；Monitor 的 M-n 由 TK-293 / 294 |
| D-57 关闭窗口不停进程 | 关窗默认后台运行；菜单「停止项目并关闭窗口」；总览显示后台项目，无事可做自动关闭 | TK-303 / 331 |
| D-58 github 上多出提交 | 把 github/main 的 e2137a7 合并进 develop；release.sh 推送全部 remote | TK-313 / 314 / 315 |
| D-59 查找已完成任务 | ⌘P 全局搜索（任务 / 讨论 / agent / Monitor / scheduler / 阶段） | TK-320 |
| D-60 游离 worktree | 清理 `.claude/worktrees` 下的游离 worktree，并禁止会话调用 EnterWorktree / ExitWorktree | TK-323 / 324 |
| D-61 默认 Provider / Profile | Profile 槽位可「使用默认 provider」，项目可「使用默认 profile」 | TK-332 |
| D-62 智能 Profile 网关识别 | 按网关映射 Profile，网络变化时暂停相关 agent 并确认；取网关 MAC 需申请「本地网络」权限 | TK-333 / 334 |
| D-63 主入口 `/` skill | 扫描项目级 / 用户级 / .agents / 插件 skill；分诊与执行规则写进提示词 | TK-337 / 338 |
| D-64 Artifact | 文档目录可配置，app 代写并提交到主工作分支；右栏文档列表与预览；规格见 [artifacts.md](artifacts.md) | TK-339 / 340 / 341 |

### D-65 ~ D-74 结论索引（2026-12-01 ~ 12-03）

| 讨论 | 结论 | 落地 |
|---|---|---|
| D-65 智能 Profile 拿不到网关 MAC | 用户点过「允许」但系统「本地网络」开关是关的；后续用持久日志定位到 app 内 arp 输出被脱敏并修复 | TK-344 / 348 |
| D-66 重启后模型与配置不一致 | 先观察；出现新会话也不一致的证据后，用户同意建调查任务 | TK-352 |
| D-67 Flagship 能力经 MCP 开放给 agent | 仅 architect、仅本项目；R0 只读 / R1 可 30 分钟免确认 / R2 逐次确认 / R3 不提供；规格见 [agent-control.md](agent-control.md) | TK-355 ~ 358 |
| D-68 项目之间的沟通渠道 | architect 之间经 app 中转的问答 / 请求（X-n），有限流与防转问；规格见 [cross-project.md](cross-project.md) | TK-360 ~ 362 |
| D-69 项目归档释放磁盘空间 | 清理 worktree + 打包数据目录，可恢复；规格见 [project-archive.md](project-archive.md) | TK-370 ~ 372 |
| D-70 elm-query 的 repoPath 改不了 | 方案 B 已做（直接改 project.json）；方案 A 用户要求先不做。用户随后提出「仓库目录 / 主工作分支 / 发布分支 / 主工作目录 / 发布脚本」新模型，4 个细节**待用户答复**（仓库目录在 main/release 分支不同时检出哪个分支、reviewer 发现主工作目录不对时是否自动切回、该项目新机制上线后如何迁移、TK-373 是否并入）；12-07 在 D-1 再次请示 | TK-374（done）、TK-373（挂起） |
| D-71 用户输入 #8691 丢失 | 先观察，再出现一次就建调查任务（health-watcher 跟进） | — |
| D-72 Flagship 理念介绍 slides | 改为 3D 沉浸式演示（按大纲第 4 版分镜，HTML 重建界面，手动 / 自动播放）；另按第 3 版大纲出一份 coslides「文字 + 截图」版 | TK-387（3D 演示）、TK-388（coslides 版）；TK-380 取消 |
| D-73 Artifact 并入讨论 | 讨论主题支持 html、可修改主题、提问评论与 needs-user 判定；规格见 [discussions.md](discussions.md) | TK-381 ~ 384 |
| D-74 讨论入库（讨论和代码一起进 git） | 不做全部入库；讨论可绑定仓库文件，主题以文件为准，讨论中是本机草稿，定论时提交一次；一份文件只对应一个讨论；Artifact 一起迁移并取消。规格见 [discussion-repo.md](discussion-repo.md) | TK-389（文档）及后续实现任务 |

### D-75 ~ D-77 与 v1.0（2026-12-03 ~ 12-07）

| 讨论 / 事件 | 结论 | 落地 |
|---|---|---|
| D-75 理念介绍 3D 演示分镜（第 4 版） | 绑定 `docs/artifacts/flagship-intro-outline.md`，已定论 | TK-387 |
| D-76 / D-77 理念介绍演示页 | 分别绑定 coslides 版目录与 3D 版 `flagship-intro.slide.html`，主题跟随仓库文件 | TK-387 / 388 |
| v1.0.0 公开发布（12-05） | 仓库清除公司与个人环境信息后在 GitHub 公开；新增敏感信息扫描（pre-commit 与 release.sh）与公开仓库规则（见仓库 `CLAUDE.md`）；README 由 TK-400 补齐 | 截至 12-07 已发布到 v1.0.4 |

### P-7 agent 提示词梳理与优化阶段小结（2026-12-07 ~ 12-08，用户在 D-92 要求启动 P-8 时收尾）

- 计划内完成 15 个，计划外插入 21 个（计划外占比 58%）。
- 计划内：common / worker / reviewer / triage / task-manager / architect / monitor 各角色的提示词全部改版并发布（TK-418 ~ 431）。配套 app 能力：
  - architect 自己执行的任务；
  - 项目设置「合并检查」；
  - 合并请求 / 结果由 app 自动通知；
  - 讨论回复直投订阅者；
  - `guide(topic)`；
  - 带 reason 的挂起不自动解除。
- 计划外：界面打磨、合并护栏分轻量段 / 压力段（TK-438、451，D-89）、测试稳定性（TK-445、450）、Jev 路由离线评测（TK-432、443，D-88），以及 3 次发布。
- 退出标准：讨论全部定论 ✅；修改全部合并并发布 ✅；提示词变更说明见下表 ✅；各项目 memory 中已被模板覆盖的条目只清理了 flagship 自身，其他项目转「随时」处理 ⚠️。

**提示词变更说明（`resources/prompts/`）**

| 讨论 | 涉及模板 | 主要变化 | 任务 |
|---|---|---|---|
| D-79 | `common.md`、`architect.md` | 公共规则精简：加 MCP 工具速查表；角色专属内容移入各自模板；新增「运行与资源纪律」；architect 可建「自己执行」的任务（`selfAssign`，不进派单） | TK-418、419 |
| D-80 | `worker.md` | 等待 / 打回规则合成一张表；补共享环境安全规则；删去 flagship 专属细则（改由项目附加提示词承载） | TK-420 |
| D-81 | `reviewer.md` | 合并检查改读项目设置（命令 + 分档）；补钩子拦截与偶发失败的处理规则；合并请求 / 结果由 app 自动通知，暂缓合并后由 app 唤醒 | TK-421、422、423 |
| D-82 | `common.md`、`monitor.md` | common 按角色条件段落输出；Monitor 批次不再做恢复自检，instructions 并入系统提示词，统一 M-n 身份与会话生命周期 | TK-424、425 |
| D-83 | `architect.md` | 被动事件速查表；低频长流程移入 `guide(topic)` 按需读取；修正过时内容；带 reason 的挂起不自动解除 | TK-429、430、431 |
| D-84 | `triage.md` | 讨论回复由 app 直投订阅者，triage 不再中转；保留 `[input #n]`；路由判定表；标记合一；删去其他项目的示例 | TK-426、427 |
| D-85 | `task-manager.md` | 模板改版；例行走查只读有变化的任务（`task_list(updatedSince)`） | TK-428 |
| （P-7 期间） | 各模板与 app 文案 | 对用户提到 worker / Monitor / scheduler 时用显示名，不用编号 | TK-446 |

### P-8 新人友好性优化阶段小结（2026-12-08，用户在 D-97 确认结束）

- 计划内完成 6 个，计划外 3 个（计划外占比 33%）。走查报告与问题清单见 [onboarding.md](onboarding.md)（D-94 定稿）。
- 计划内：
  - TK-453：首次启动欢迎页与空态「下一步」卡片；
  - TK-454：概念 tooltip、术语表与术语统一（左栏 WORKER 组改名「团队」，Architect 留在组内，D-92）；
  - TK-458：帮助面板；
  - TK-455：新建项目表单精简（外层为名称 + 仓库 + 主工作分支（必填）+ 目标，D-94）；
  - TK-456：左栏「设置」入口，设置页分常用 / 高级；
  - TK-457：主入口「待你处理」摘要条（系统通知保持默认关闭，引导里不提，D-92）。
- 计划外：
  - TK-459：详情面板后退 / 前进导航，对象引用改为可点击链接；
  - TK-460：CLAUDE.md 合并检查改为轻量段 + 压力段；
  - TK-461：按领域拆分 `styles.css`。
- 退出标准：报告定稿 ✅；「必须改」O-1 ~ O-6 全部合并 ✅；在线指导上线、可关闭可重开 ✅；「已发布并经用户试用认可」✅（2026-12-11 用户在 D-1 确认）。
- 遗留：在真实环境补走（分诊 → 讨论 → 执行 → 合并 → 发布链路、结构化提问表单、Monitor 批准、C-n 确认），结果回填 onboarding.md §6。
- 合并检查（C-1，12-08）：轻量段为 install / lint / typecheck / test，全量 e2e 改为压力段，合并时不跑，由 reviewer 空闲时补跑。

### P-10 资源与独占锁阶段小结（2026-12-10，用户在 D-107 确认结束）

- 来源：D-105（跨项目「暂停 e2e」协作的改进）→ D-106 定稿 [resources.md](resources.md)。
  - 本机计算资源 `local:compute`：任务默认共享（S 锁），独占（X 锁）须经用户批准，在可独占期 20:00–08:00 内按队列执行。
  - 共享访问自动让出、释放后自动恢复；宽限 15 分钟后中断仍在运行的会话的当前一轮，不结束进程。
  - Monitor 和 scheduler 不受锁约束。
- 计划内：
  - TK-492：主进程，包括锁管理器、派单 / 合并暂缓 / 压力段接入、`resource_*` MCP 工具、e2e 启动前检查锁、会话中断；
  - TK-493：界面，包括顶部状态条、设置 → 资源、独占申请确认卡、任务详情资源信息。
- 计划外：
  - TK-494：自绘窗口标题栏；
  - TK-495：修复它的压力段失败。
- 退出标准：
  - §10 验收要点有单测、集成测试与 e2e 截图 ✅；
  - 端到端演练由注入时钟的集成测试完成，中断经真实 PTY 手工验证 ✅；
  - 跨项目自助申请 ⏳：要等恢复发布后，对方升级到含本功能的版本。
- 遗留：
  - 尚未在真实夜间可独占期跑过一次；
  - 中断后清空输入框依赖 Claude Code 当前终端行为，CLI 升级后需要复核。

### P-11 组件化与接入 DSH（M0 + M1）阶段小结（2026-12-13，用户在 D-109 确认结束）

- 来源：D-103 → D-108 定稿 [dsh-integration.md](dsh-integration.md)（方案 A2：项目任务在上，DSH Team 任务是执行明细；向上只读镜像，向下只在派发时播种）。
- 计划内：
  - TK-503（M0）：仓库改为 yarn workspaces，抽出 `packages/board-core`。core 里有类型、状态迁移与校验规则、纯函数，以及 `StoragePort` 接口（附 MemoryStorage 和契约检查）；Flagship 的 BoardStore 实现 StoragePort，行为不变。
  - TK-504（M1 预研）：在隔离目录验证 DSH 接口，结果写在 dsh-integration.md §9 和附录 [dsh-spike.md](dsh-spike.md)，不推翻 A2。
  - TK-505（M1）：新包 `packages/dsh-plugin`，包含讨论工具、提示词段 `flagship:policy`，前置注册接管 `ask_user_question`，以及右侧栏讨论 tab。tab 与 host 之间走插件 HTTP 路由，鉴权用 required，变化经 SSE 推送；实现说明见 §10。
- 计划外：TK-506，costService 测试依赖真实时钟。计划外占比 25%。
- 退出标准：
  - M0 合并：轻量段与压力段 #26 通过 ✅；
  - 预研报告 ✅；
  - M1 合并，并在隔离的 Web 环境里端到端走通「建讨论 → 提问 → tab 作答 → 答案回到会话（含迟到回复）→ 定论」✅；
  - 敏感扫描通过 ✅；
  - 用户确认 M1 体验后再决定是否开始 M2 ⏳：另开讨论跟进。
- 遗留：
  - DSH Desktop 未实测；
  - timed 模式要用户自己 patch agent preset；
  - 回复讨论、更新任务这类完整业务操作的编排还在 BoardStore 里，M2 要复用的话需要在 core 里加基于 StoragePort 的 service 层。

### D-78 ~ D-106 结论索引（2026-12-07 ~ 12-10）

| 讨论 | 结论 | 落地 |
|---|---|---|
| D-78 面向开源 | 定稿 [open-source.md](open-source.md)：MIT 许可证、中文为主 + 英文 README、贡献指南 / 行为准则 / 安全披露（只走 GitHub 私密公告）、清理本机路径与环境假设；**CI 先不加** | TK-413 / 414 / 415 |
| D-79 ~ D-85 各角色提示词梳理 | 见上文「P-7 阶段小结」的提示词变更说明 | TK-418 ~ 431 |
| D-86 P-7 是否结束 | 用户在 D-92 要求启动 P-8 时收尾 | — |
| D-87 / D-88 用 Jev 实现 triage 路由 | 定稿 [triage-jev.md](triage-jev.md)：先离线评测（含 Haiku 对照），再做全局开关「Haiku 会话 / Jev」，Jev 低置信或出错时回落到 triage 会话；评测功能 12-09 删除，结论保留 | TK-432 / 443 / 467 / 485 / 486 |
| D-89 reviewer 批量合并 | 不做批量合并；改为合并检查分「轻量段 / 压力段」：压力段（全量 e2e）合并时不跑，标 stressCheck 的任务由 reviewer 空闲时补跑，失败建修复任务，未清零不许发布 / 结束阶段 | TK-438 / 451 / 460，C-1 |
| D-90 / D-93 / D-100 / D-101 / D-104 跨项目请求暂停 e2e | 逐次由用户确认；催生了 D-105 的机制改进 | — |
| D-91 是否再发布一次 | 已发布 v1.0.7 | TK-442 |
| D-92 / D-94 P-8 新人友好性 | 走查报告定稿 [onboarding.md](onboarding.md)，见上文「P-8 阶段小结」 | TK-440、453 ~ 458 |
| D-95 讨论的生命周期 | 定稿 [discussion-lifecycle.md](discussion-lifecycle.md)：讨论「结论」区 + 讨论 ↔ 任务双向关联（用户回复与定论结论自动同步进任务）；新增 `closed`（作废）状态；needs-user 超 7 天提醒 architect | TK-468 / 469 |
| D-96 轻量对话窗口 | 定稿 [quick-chat.md](quick-chat.md)：做「建项目助手」；主入口提速（处理状态、追问直达、简单问题直接答），不新增对话方式；不设 P-9（已归档），全部走随时通道 | TK-471 / 472 / 475 / 478 / 481 / 490 |
| D-97 P-8 是否结束 | 用户确认结束 | — |
| D-98 讨论分三类 | 「确认 / 讨论 / 文档」：只存 `quick` 标记，确认类定论即归档，quick 讨论出现追问自动升级为普通讨论；找用户确认前先在相关讨论里继续 | TK-470 |
| D-122 小改动直改与「审查」讨论 | 定稿 [quick-change.md](quick-change.md)：讨论新增第四类「审查」，在里面看 diff、按行提意见；直改由 Architect 改完、用户点「合入」 | TK-551（审查）/ TK-552（直改） |
| D-124 主脑 + 工位 | 定稿 [lead-slot.md](lead-slot.md)：先做「消息直达 Architect」与「app 自动合并」两个项目开关，默认关闭；后两步看效果再定 | TK-555（消息直达）/ TK-557（自动合并） |
| D-99 主入口消息线程 | 新增「对话分组」显示模式（系统开关）；12-16 起默认对话分组，时间线保留为可选项 | TK-473 / 482 / 484 / 511 |
| D-125 统一主时间线 | 定稿 [unified-timeline.md](unified-timeline.md)：消息和事件存进每个项目一个的 SQLite；主时间线显示全部，各详情面板是它的子集，用同一个组件；同一个对象的消息合成一组 | TK-559 / 560 / 561 |
| D-102 集成目录不干净 | 提示里列出文件明细，未跟踪文件可一键「移到隔离区」（可恢复、需确认） | TK-487 |
| D-103 讨论 / 任务 / Roadmap 抽成组件集成到其他多 agent 体系 | 初期目标 DSH；DSH 原生插件为主，同时保留通用 MCP server；先在本仓库拆成 monorepo 独立包，Flagship 自己先用；任务模型继续调研后再定（转 D-108） | D-108 |
| D-105 跨项目「暂停 e2e」协作改进 | 做「资源与独占锁」机制；机制落地前跨项目暂停 e2e 每次问用户，有截止时间的确认到期未答默认拒绝并主动告知对方 | D-106 |
| D-106 资源与独占锁 | 定稿 [resources.md](resources.md)，见上文「P-10 阶段小结」 | TK-492 / 493 |
| D-107 P-10 是否结束 | 用户确认结束；目前没有计划中的阶段 | TK-496 |

### D-107 ~ D-109（2026-12-11 ~ 12-13）

| 讨论 | 结论 | 落地 |
|---|---|---|
| D-108 讨论 / 任务 / Roadmap 组件化方案（任务模型详细设计） | 采用 A2；先 M0 再 M1，M2 / M3 等用户确认 M1 体验后再排；在本机隔离目录安装 DSH 验证 | P-11：TK-503 / 504 / 505 |
| D-109 P-11 是否结束 | 用户确认结束；目前没有计划中的阶段 | TK-507 |

### D-110 ~ D-113（2026-12-13 ~ 12-21）

| 讨论 | 结论 | 落地 |
|---|---|---|
| D-110 M1 试用与是否开始 M2 | 用户自己按 `packages/dsh-plugin` 的 README 装上试用；M2 等用户试用满意并提出后再写方案，architect 不主动推进 | — |
| D-111 把另一个项目的工作流引擎集成进 Flagship（业务 step 以外挂插件包提供） | 待用户回答（needs-user） | — |
| D-112 `@flagship/dsh-plugin` 安装（绑定 README） | 安装报 `declares no dsh.bundle`：补 bundle 声明，版本放宽到 `0.2.3-alpha.4 \|\| 0.3.0-rc.1`；用户 12-21 在 DSH Desktop 上实测可安装、「讨论」tab 可用；写操作、SSE 推送、提问接管在 Desktop 上未逐项验证 | TK-526 / 529 |
| D-113 用户输入二次转交的用例盘点与 triage 提示词优化 | 6 条建议全部采纳：task-manager 改白名单 + 排除项、`[to:]` 只转一次不抄送、关于 Flagship 自身 / triage 规则的指令转 architect、重发照常转发、转发后不给自己记 route_note、Jev 路由同步；提示词生效后删除各项目 triage memory 里的重复条目；发错项目窗口的情况不改动 | TK-528 |

### D-1 追问（2026-12-11，用户答复）

| 问题 | 用户决定 |
|---|---|
| 发布暂停（12-07 起）是否解除 | 解除，恢复原规则：默认由用户在界面发布；只有用户明确授权「某任务完成后发布」时 architect 才发布 |
| P-8「已发布并经用户试用认可」 | 认可，补记为已达成 |
| P-10 是否专门做夜间可独占期演练 | 不专门演练，等下次真有独占需求时自然验证，有问题再修 |
| TK-373（项目设置修改主分支目录） | 取消，以后需要时再提 |
| 接下来的方向 | 等 D-103 方案定了，再排「组件化 / 接入 DSH」阶段；期间按需求走随时通道 |

### 当前待定（2026-12-21）

- **M2 是否开始**（看板与 Team 任务镜像）：用户已在 DSH Desktop 装上 M1；等用户试用满意并提出后再排（D-110）。
- **D-111**（另一个项目的工作流引擎集成进 Flagship）：14 题等待用户回答。
- **TK-528 发布后**：architect 删除各项目 triage memory 里已被提示词覆盖的重复条目（D-113）。
- **TK-531**（P0）：主工作分支未检出的项目无法定论入库，待修复。
- **P-8 遗留**：真实环境补走链路的结果待回填 [onboarding.md](onboarding.md) §6。
- **P-10 遗留**：尚未在真实的夜间可独占期跑过（用户决定不专门演练）。
- 当前没有进行中或计划中的阶段，需求走随时通道。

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
| TK-444 重启提示框加「取消」：取消本次自动重启，顶部横幅保留「立即重启」（SelfUpdater.cancelAutoRestart，更新的提交重新提示） | A1 | P0 | TK-52 |
| TK-115 删除过时的"重启全部会话"名单提示 | D | P1 | TK-64 |
| TK-116 终端按需 attach | 性能 | P1 | — |
| TK-117 固定代码签名身份 | 发布 | P1 | — |
| TK-118 修正 sign-mac.sh 注释 | 发布 | P2 | TK-117 |
| TK-119 scheduler 详情重排版 | D | P2 | TK-111 |
| TK-120 Monitor 后端 | C | P1 | — |
| TK-121 Monitor 界面 | D | P1 | TK-120 |
| TK-122 为 demo 建 Monitor（已取消：用户自己建，D-10 第 5 题） | — | P2 | TK-120 |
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
| TK-136 防发错项目（二）：发送前检查是否提到其他已打开项目，命中时确认（可改发） | P1 | — | released（2026-12-03 已下线，TK-392） |
| TK-137 防发错项目（三）：用户消息"移到其他项目"，原项目标记已移走并通知已转发的收件人作废 | P1 | — | released |
| TK-138 防发错项目（四）：triage 把关，明显不属于本项目的消息不转发，提示用户移过去 | P2 | TK-137 | released（2026-12-03 已下线，TK-392） |
| TK-139 task-manager 调度不再逐轮向用户汇报：没派单的轮次静默，派单结果只记时间线 | P1 | — | released |
| TK-140 休眠收件人的待投递注入持久化，app 重启后不丢（含 TK-137 的消息作废通知） | P2 | — | released |
| TK-141 右栏 Workers 区块并入左栏 Worker 组：新增 worker 入口、详情/配置入口移到左栏 | P2 | — | released |
| TK-142 修复 yarn test 间歇失败：proper-lockfile 锁刷新在临时目录被删后抛未处理异常（ECOMPROMISED） | P1 | — | released |
| TK-143 Flagship 启动的会话禁用指定插件（默认禁用 cc-plugin-you-should-know），设置页可配置 | P1 | — | released |
| TK-144 Monitor 左栏行布局修正；未启动的 Monitor 点击直接打开详情；主入口信息流加"打开详情 / 批准"按钮 | P1 | — | released |
| TK-145 创建 Monitor health-monitor：监视 Flagship 运行情况，发现优化点后自动建任务，没把握的先问用户 | P2 | — | done |
| TK-146 暂停但保持执行中"的僵尸任务：提示词禁止这样暂停；watchdog 识别并交 task-manager 释放；长时间空闲的 worker 不再被它阻挡重启 | P1 | — | released |
| TK-147 主入口支持回复某条消息：引用原文，默认送给原消息的发送者 | P1 | — | released |
| TK-148 发送时已确认"就发本项目"的消息，triage 不再做防发错项目检查（同样跳过从别的项目移来的消息） | P1 | — | released（2026-12-03 已下线，TK-392） |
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
| TK-177 防发错项目确认框支持快捷键：Enter 改发到推荐项目，Esc 不转发（仍发本项目） | P2 | — | released（2026-12-03 已下线，TK-392） |
| TK-178 防发错项目：记录每次确认结果（misdirect_check 事件），供 health-monitor 分析误报 | P2 | TK-177 | released（2026-12-03 已下线，TK-392） |
| TK-179 health-monitor 纳入防发错误报（misdirect_check / send_anyway）并补充分析规则 | P2 | — | done（2026-12-03 已下线，TK-392） |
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
| TK-202 两个项目共用同一仓库时任务分支同名互相覆盖（demo / demo-multiple-user 的 TK-15 都是 task/TK-15-item），巡检随之误报“已合并任务不在主工作分支” | P1 | — | — | released |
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
| TK-258 总览窗口：每个项目显示 Roadmap 进度条（阶段节点 + 当前完成进度） | P1 | — | — | released |
| TK-259 性能：主入口时间线 groupTimeline 在 2 万条事件时 253ms 且增长快于线性 | P2 | — | — | released |
| TK-260 docs: roadmap.md 补记 P-4 阶段小结，任务索引补到最新 | P2 | — | — | released |


### 任务索引（续，TK-261 起；状态截至 2026-12-01）

P-6 列标注阶段内任务；其余为随时通道（P-5 / P-6 期间的计划外插入）。

| 任务 | 优先级 | 阶段 | 状态 |
|---|---|---|---|
| TK-261 签名改用 Apple Development 证书（D-47） | P1 | — | released |
| TK-262 时间线搜索栏压成一行 | P0 | — | released |
| TK-263 派单优先便宜的 worker（L → M → H，同档按单价） | P1 | — | released |
| TK-264 docs: 手机远程需求与协议（D-48） | P1 | — | released |
| TK-265 手机远程：中继 relay/ | P1 | P-6 | released |
| TK-266 手机远程：Claude 5 小时 / 周额度读取 | P1 | P-6 | released |
| TK-267 手机远程：电脑端 RemoteService | P1 | P-6 | released |
| TK-268 手机远程：手机 PWA | P1 | P-6 | released |
| TK-269 调研：FC 与轻量服务器费用对比 | P0 | P-6 | done |
| TK-270 自动更新后刷新 macOS 图标缓存 | P2 | — | released |
| TK-271 快照接入 Claude 额度 | P1 | P-6 | released |
| TK-272 docs: mobile.md 改为 FC 大陆 + 10 秒短轮询 | P1 | P-6 | released |
| TK-273 watchdog 合并中仍报“久未合并” | P2 | — | released |
| TK-274 执行时段用例派单竞态 flake | P1 | — | released |
| TK-275 额度重置后补唤醒被跳过的合并请求 | P1 | — | released |
| TK-276 切换 profile 后旧限额徽标不清除 | P2 | — | released |
| TK-277 docs: model-profiles.md（D-51） | P1 | — | released |
| TK-278 模型 Profile：全局 + 项目引用 + 槽位绑定 | P0 | — | released |
| TK-279 提问表单「其它」改为带选择框的选项 | P1 | — | released |
| TK-280 docs: 槽位级 envProfile | P1 | — | released |
| TK-281 巡检误报 npx MCP 服务器与僵尸进程 | P2 | — | released |
| TK-282 重组右键菜单与设置界面（D-52） | P0 | — | released |
| TK-283 挂起条件部分满足时逐条显示 | P0 | — | released |
| TK-284 设置页分页 + 模型页重新设计（D-53） | P0 | — | released |
| TK-285 env profile 改名 Model Provider（D-53） | P0 | — | released |
| TK-286 首次进入多行模式的浮动提示 | P0 | — | released |
| TK-287 ⌘⇧↑ 切换到上一个待回答讨论 | P0 | — | released |
| TK-288 跟随 Profile 槽位时只选槽位 | P0 | — | released |
| TK-289 architect.md：建任务后回报用户 | P0 | — | released |
| TK-290 W-n 编号（一）：数据模型、迁移、MCP、提示词（D-56） | P0 | — | released |
| TK-291 W-n 编号（二）：界面显示与改名 | P0 | — | released |
| TK-292 watcher 设置的会话分区不显示模型配置 | P0 | — | released |
| TK-293 watcher 改名 Monitor + M-n 编号 | P0 | — | released |
| TK-294 @ 列表统一格式，提交为 @编号 | P0 | — | released |
| TK-295 项目休眠时开始输入即预唤醒 infra | P0 | — | released |
| TK-296 triage 限额时用户消息排队补送 | P0 | — | released |
| TK-297 问题陈述历史版本改版 | P0 | — | released |
| TK-298 新建项目选一个模型 Profile | P0 | — | released |
| TK-299 「＋ 新项目」在新窗口打开 | P0 | — | released |
| TK-300 分诊纠错与 input_handoff | P0 | — | released |
| TK-301 主入口右键菜单 | P0 | — | released |
| TK-302 详情面板与右栏右键菜单 | P0 | — | released |
| TK-303 关窗后台运行（D-57） | P0 | — | released |
| TK-304 Monitor / scheduler 概览显示创建的任务 | P0 | — | released |
| TK-305 左栏主入口去掉数字徽标 | P0 | — | released |
| TK-306 讨论已读状态 | P0 | — | released |
| TK-307 消除「Electron 意外退出」系统对话框 | P0 | — | released |
| TK-308 执行中任务负责人闲置时催办与升级 | P0 | — | released |
| TK-309 scheduler 设置页合并任务与运行记录 | P0 | — | released |
| TK-310 发布（TK-309 之后） | P0 | — | done |
| TK-311 总览窗口项目标题可点击 | P0 | — | released |
| TK-312 总览窗口改为过渡窗口 | P0 | — | released |
| TK-313 release.sh 推送全部 remote（D-58） | P0 | — | released |
| TK-314 合并 github/main 的 e2137a7 | P0 | — | released |
| TK-315 发布并推送 github / origin | P0 | — | done |
| TK-316 左栏 Monitor 状态文案 | P0 | — | released |
| TK-317 成本面板 10 分钟实时消耗曲线 | P0 | — | released |
| TK-318 成本面板改为过渡窗口 | P0 | — | released |
| TK-319 「＋ 新项目」显示 ⇧⌘N 提示 | P0 | — | released |
| TK-320 ⌘P 全局搜索（D-59） | P0 | — | released |
| TK-321 分组标题去掉忙碌小黄点 | P0 | — | released |
| TK-322 Esc 收起面板后的焦点；⌃C 结束干预 | P0 | — | released |
| TK-323 .claude/worktrees 加入 .gitignore | P1 | — | released |
| TK-324 禁用 EnterWorktree / ExitWorktree（D-60） | P0 | — | released |
| TK-325 环境自检改用 Profile 解析后的配置 | P0 | — | released |
| TK-326 成本面板加载慢：transcript 增量读取 | P0 | — | released |
| TK-327 全局设置页重构 | P0 | — | released |
| TK-328 项目设置页重组 | P1 | — | released |
| TK-329 「模型与运行」表单精简 | P2 | — | released |
| TK-330 eventLog 增量读取 | P1 | — | released |
| TK-331 后台项目无事可做自动关闭 | P0 | — | released |
| TK-332 默认 Model Provider / 默认 Profile（D-61） | P0 | — | released |
| TK-333 智能 Profile：按网关映射（D-62） | P0 | — | released |
| TK-334 智能 Profile 取网关 MAC（本地网络权限） | P1 | — | released |
| TK-335 同步各 remote 到 develop（scheduler 生成） | P1 | — | released |
| TK-336 公共提示词推送规则改由项目约定授权 | P0 | — | released |
| TK-337 主入口 `/` skill 列表（D-63） | P0 | — | released |
| TK-338 提示词：`/skill` 分诊与执行规则（D-63） | P0 | — | released |
| TK-339 Artifact（一）后端（D-64） | P0 | — | released |
| TK-340 Artifact（二）界面（D-64） | P0 | — | released |
| TK-341 详情面板钉住（分屏） | P0 | — | released |
| TK-342 同步各 remote 到 develop（scheduler 生成） | P1 | — | released |
| TK-343 docs: roadmap.md 补到最新 | P2 | — | released |
| TK-344 调查：智能 Profile 在 app 内拿不到网关 MAC | P0 | — | released |
| TK-345 docs: 同步 D-1（12-01）结论 | P2 | — | released |

### 任务索引（续，TK-346 起；状态截至 2026-12-03）

12-01 起不再设阶段（D-1），全部走随时通道。

| 任务 | 优先级 | 状态 |
|---|---|---|
| TK-346 release.sh：发布前合入各 remote 的 main，按最大版本算版本号（D-58 后续） | P0 | released |
| TK-347 发布 v0.3.59（显式指定版本） | P0 | done |
| TK-348 智能 Profile：用 gateway.log 定位 app 内 arp 被脱敏的根因并修复（D-65） | P0 | released |
| TK-349 发布（被自动派给 worker，worker 无权发布） | P1 | cancelled |
| TK-350 发布：TK-344 + TK-346 合并后发布 | P1 | done |
| TK-351 保存 Artifact 目录时自动创建目标目录 | P0 | released |
| TK-352 调查：重启后会话实际模型与配置不一致（D-66） | P2 | released |
| TK-353 修复：项目空闲休眠与用户输入竞态 | P1 | released |
| TK-354 详情面板标题栏重排（Pin / 钉住 / 关闭，⇧⌘P / ⇧⌘\） | P0 | released |
| TK-355 docs: agent-control.md（D-67） | P1 | released |
| TK-356 agent 操控 Flagship（一）：确认框架（D-67） | P1 | released |
| TK-357 agent 操控 Flagship（二）：R0 只读工具（D-67） | P1 | released |
| TK-358 agent 操控 Flagship（三）：R1 / R2 写入工具（D-67） | P1 | released |
| TK-359 新建项目默认 worktree 目录改为 `~/.flagship/worktrees/{projectId}` | P0 | released |
| TK-360 docs: cross-project.md（D-68） | P1 | released |
| TK-361 跨项目沟通（一）后端 + 提示词（D-68） | P1 | released |
| TK-362 跨项目沟通（二）界面：时间线「跨项目」卡片（D-68） | P1 | released |
| TK-363 关闭详情面板时自动解除钉住 | P0 | released |
| TK-364 快捷键列表在窗口够宽时两列显示 | P0 | released |
| TK-365 运行模式：默认 / 贫穷 / 效率（规格见 [dispatch.md](dispatch.md)） | P0 | released |
| TK-366 修复 e2e 偶发失败：detail-head-controls.spec.ts | P1 | released |
| TK-367 新建项目默认 worker 改为 1H/2M/2L | P0 | released |
| TK-368 发布：TK-363 合并后发布 | P0 | done |
| TK-369 一次性迁移：现存项目各加一个 L 档 worker「W-L-2」 | P0 | released |
| TK-370 docs: project-archive.md（D-69） | P0 | released |
| TK-371 项目归档后端：清理 worktree + 打包数据目录，支持恢复（D-69） | P0 | released |
| TK-372 项目归档界面（D-69） | P0 | released |
| TK-373 项目设置支持修改主分支目录 repoPath（D-70 方案 A） | P1 | cancelled（2026-12-11 用户在 D-1 决定取消） |
| TK-374 应急：elm-query 的 repoPath 改为 demo-workspace-integration（D-70 方案 B） | P0 | done |
| TK-375 同步各 remote 到 develop（scheduler 生成，12-02） | P1 | done |
| TK-376 会话列表 Provider 标签按实际生效的 Provider 显示 | P1 | released |
| TK-377 巡检「命令长时间运行」摘要保留关键参数 | P2 | released |
| TK-378 同步各 remote 到 develop（scheduler 生成，12-03） | P1 | done |
| TK-379 待发布 / 已完成任务行显示合并或完成时间 | P0 | released |
| TK-380 Flagship 理念介绍 slides：先写大纲，确认后用 coslides 生成 | P0 | cancelled（D-72 改为 TK-387 / 388） |
| TK-381 docs: 讨论主题增强与提问评论（D-73，[discussions.md](discussions.md)） | P0 | released |
| TK-382 讨论主题增强后端（D-73） | P1 | released |
| TK-383 讨论主题增强界面（D-73） | P1 | released |
| TK-384 docs: 讨论 html 主题的布局约定（D-73） | P0 | released |
| TK-385 docs: roadmap.md 补到最新 | P2 | released |

### 任务索引（续，TK-386 起；状态截至 2026-12-07）

| 任务 | 优先级 | 状态 |
|---|---|---|
| TK-386 docs: discussions.md 全屏按钮改为「当前窗口内全屏」 | P2 | released |
| TK-387 Flagship 理念介绍 3D 沉浸式演示（按第 4 版分镜，D-72 / D-75） | P0 | done |
| TK-388 coslides「文字 + 截图」版理念介绍 slides（第 3 版大纲） | P0 | released |
| TK-389 docs: 讨论入库与 Artifact 迁移（D-74，[discussion-repo.md](discussion-repo.md)） | P0 | released |
| TK-390 讨论入库（一）后端 + Artifact 迁移 + 提示词（D-74） | P1 | released |
| TK-391 讨论入库（二）界面：「文档」分组、绑定与草稿状态、@ 文件，移除 Artifact 面板（D-74） | P1 | released |
| TK-392 移除防发错项目的检查与确认，项目设置去掉「匹配词」，新增 ⌘. 打开项目设置 | P0 | released |
| TK-393 发布（TK-391 合并后，用户授权） | P0 | done |
| TK-394 同步各 remote 到 develop（scheduler 生成，12-04） | P1 | done |
| TK-395 总览窗口：后台运行的项目卡片压缩为一行 | P0 | released |
| TK-396 讨论详情面板布局调整 | P0 | released |
| TK-397 总览窗口：「彻底关闭」只在后台运行的项目上显示 | P0 | released |
| TK-398 同步各 remote 到 develop（scheduler 生成，12-05） | P1 | done |
| TK-399 注入代理变量时把 127.0.0.1 / localhost 并入 NO_PROXY（避免本机 MCP 被代理劫持） | P1 | released |
| TK-400 新增仓库根目录 README.md（GitHub 公开仓库介绍） | P0 | released |
| TK-401 调查某项目 architect 反复「启动后 30 秒无 pid」 | P2 | released |
| TK-402 新建项目预检：目录不是 git 仓库时提供「初始化 git 仓库」 | P0 | released |
| TK-403 预检跟进：初始化后一并应用后续补全，补全后自动提交 | P0 | released |
| TK-404 讨论表单支持选填题 | P0 | released |
| TK-405 左右侧栏可收起（⌘J / ⌘K / ⇧F12） | P0 | released |
| TK-406 修复项目空闲休眠清扫的检查-执行竞态（TK-353 漏掉的路径） | P1 | released |
| TK-407 提问评论之后已有新回复的讨论不再算「待回答」 | P0 | released |
| TK-408 任务详情面板重排：描述为主，元信息收拢折叠 | P0 | released |
| TK-409 同步各 remote 到 develop（scheduler 生成，12-06） | P1 | done |
| TK-410 同步各 remote 到 develop（scheduler 生成，12-07） | P1 | done |
| TK-411 docs: roadmap.md 补到 TK-410 | P2 | released |

### 任务索引（续，TK-411 起；状态截至 2026-12-10）

| 任务 | 优先级 | 状态 |
|---|---|---|
| TK-411 docs: roadmap.md 补到 TK-410 | P2 | released |
| TK-412 修复：阶段完成讨论以「flagship」为发起人被自动订阅，回复转给不存在的会话 | P1 | released |
| TK-413 开源（一）：LICENSE、CONTRIBUTING、CODE_OF_CONDUCT、SECURITY、issue / PR 模板（D-78） | P1 | released |
| TK-414 开源（二）：英文 README.en.md，中文 README 补充（D-78） | P1 | released |
| TK-415 开源（三）：去掉对作者本机路径与环境的假设（D-78） | P1 | released |
| TK-416 左上角项目名过长时自动缩小字号 | P0 | released |
| TK-417 调研：盘点各角色系统提示词与 memory（P-7） | P0 | done |
| TK-418 task_create 支持「自己执行」（D-79，P-7） | P1 | released |
| TK-419 common.md 精简改版（D-79，P-7） | P1 | released |
| TK-420 worker.md 改版（D-80，P-7） | P1 | released |
| TK-421 项目设置「合并检查」（D-81，P-7） | P1 | released |
| TK-422 合并请求 / 结果由 app 自动通知（D-81，P-7） | P1 | released |
| TK-423 reviewer.md 改版（D-81，P-7） | P1 | released |
| TK-424 common.md 按角色条件段落 + monitor.md 修正（D-82，P-7） | P1 | released |
| TK-425 Monitor 会话生命周期与身份（D-82，P-7） | P1 | released |
| TK-426 讨论回复由 app 直投订阅者（D-84，P-7） | P1 | released |
| TK-427 triage.md 改版（D-84，P-7） | P1 | released |
| TK-428 task-manager.md 改版 + `task_list(updatedSince)`（D-85，P-7） | P1 | released |
| TK-429 `guide(topic)` MCP 工具（D-83，P-7） | P1 | released |
| TK-430 带 reason 的挂起不自动解除（D-83，P-7） | P1 | released |
| TK-431 architect.md 改版（D-83，P-7） | P1 | released |
| TK-432 Jev 路由离线评测（D-88） | P1 | released |
| TK-433 mermaid 语法错误时错误图残留 | P0 | released |
| TK-434 左栏 reviewer 合并时显示正在处理的 TK 号 | P0 | released |
| TK-435 agent 操作确认对话框改版 | P0 | released |
| TK-436 左右侧面板分组展开状态按项目存储 | P0 | released |
| TK-437 总览窗口：已关闭项目折叠进「已关闭」分组 | P0 | released |
| TK-438 合并护栏分「轻量段 / 压力段」（D-89） | P0 | released |
| TK-439 已定论讨论 20 分钟后才归档 | P0 | released |
| TK-440 新人视角走查（P-8） | P1 | released |
| TK-441 发布（TK-431 ~ 436） | P0 | done |
| TK-442 发布 v1.0.7 | P0 | done |
| TK-443 Jev 评测加 Haiku 对照（D-88） | P0 | released |
| TK-444 重启提示框加「取消」 | P0 | released |
| TK-445 排查 e2e overview-closed-group 稳定超时 | P0 | released |
| TK-446 对用户提到 worker 等一律用显示名 | P0 | released |
| TK-447 发布横幅 / 运行模式下拉框统一风格 | P0 | released |
| TK-448 待发布分组改为「领先 main N 个提交」 | P0 | released |
| TK-449 右侧面板移除「文档」分组 | P0 | released |
| TK-450 修复不稳定单测（sessionManager --resume 回退） | P0 | released |
| TK-451 `flagship_project_update` 的 mergeChecks 补 stress 字段 | P0 | released |
| TK-452 同步各 remote 到 develop（scheduler 生成，12-08） | P1 | released |
| TK-453 新人引导（一）：欢迎页 + 空态「下一步」卡片（P-8） | P1 | released |
| TK-454 新人引导（二）：概念 tooltip 与术语表（P-8） | P1 | released |
| TK-455 新人引导（四）：新建项目表单精简（P-8） | P1 | released |
| TK-456 新人引导（五）：左栏「设置」入口，设置页分常用 / 高级（P-8） | P1 | released |
| TK-457 新人引导（六）：主入口「待你处理」摘要条（P-8） | P1 | released |
| TK-458 新人引导（三）：帮助面板（P-8） | P1 | released |
| TK-459 详情面板后退 / 前进导航，对象引用可点击 | P0 | released |
| TK-460 CLAUDE.md：合并检查改为轻量段 + 压力段 | P1 | released |
| TK-461 重构：按领域拆分 styles.css | P2 | released |
| TK-462 roadmap.md 同步 P-7 / P-8 阶段小结 | P2 | released |
| TK-463 自动更新：打包时网络失败自动重试 | P1 | released |
| TK-464 摘要条改名「新消息」，只显示未读 | P0 | released |
| TK-465 左栏底部按钮改为单行工具栏 | P0 | released |
| TK-466 修复压力段 #5（jev-eval-settings） | P0 | released |
| TK-467 triage 路由可选 Jev（D-88） | P0 | released |
| TK-468 讨论 ↔ 任务双向关联 + 结论区（D-95） | P1 | released |
| TK-469 讨论新增 closed 状态 + needs-user 超时提醒（D-95） | P1 | released |
| TK-470 讨论分三类「确认 / 讨论 / 文档」（D-98） | P1 | released |
| TK-471 主入口提速：处理状态、追问直达、简单问题直接答（D-96） | P0 | released |
| TK-472 建项目助手（D-96） | P1 | released |
| TK-473 主入口「对话分组」显示模式（D-99） | P1 | released |
| TK-474 Pin 的讨论 1 天无更新折入「收藏」 | P0 | released |
| TK-475 建项目助手会话的成本归属 | P2 | released |
| TK-476 修复压力段 #10（board-menu） | P0 | released |
| TK-477 同步各 remote 到 develop（scheduler 生成，12-09） | P1 | done |
| TK-478 建项目助手改为聊天界面 | P0 | released |
| TK-479 项目设置「基本信息」显示主工作分支 | P0 | released |
| TK-480 新建项目页隐藏左右侧边栏 | P0 | released |
| TK-481 建项目助手可在对话里修改全部设置 | P0 | released |
| TK-482 对话分组：回复 / 追问并入原分组 | P0 | released |
| TK-483 讨论记录「更新了主题」行布局修正 | P0 | released |
| TK-484 对话分组：并入后的追问不再显示引用摘要 | P0 | released |
| TK-485 成本面板记录 Jev 调用成本 | P0 | released |
| TK-486 删除 Jev 评测功能 | P1 | released |
| TK-487 集成目录不干净：列文件明细 + 移到隔离区（D-102） | P1 | released |
| TK-488 详情面板预览集成目录文件并关联讨论 | P0 | released |
| TK-489 已关联讨论的文档点击直接打开讨论 | P0 | released |
| TK-490 建项目助手：内嵌终端确认仓库信任 | P0 | released |
| TK-491 同步各 remote 到 develop（scheduler 生成，12-10） | P1 | done |
| TK-492 资源与独占锁：主进程（P-10） | P1 | released |
| TK-493 资源与独占锁：界面（P-10） | P1 | released |
| TK-494 自绘窗口标题栏 | P0 | released |
| TK-495 修复压力段 #22（titlebar 全屏留白） | P0 | released |
| TK-496 roadmap.md 补 P-10 阶段小结 | P2 | released |
| TK-497 docs: roadmap.md 补到 TK-496、D-78 ~ D-106 结论索引 | P2 | released |
| TK-498 顶部提示（资源、发布 / 更新状态等）合并进标题栏 | P0 | released |
| TK-499 同步各 remote 到 develop（scheduler 生成，12-11） | P1 | done |
| TK-500 docs: roadmap.md 同步 D-1（12-11）结论 | P2 | released |
| TK-501 发布失败的提示保持显示，直到用户关闭 | P0 | released |
| TK-502 同步各 remote 到 develop（scheduler 生成，12-12） | P1 | done |
| TK-503 M0：yarn workspaces + 抽出 packages/board-core（P-11） | P1 | released |
| TK-504 M1 预研：隔离安装 DSH 验证接口（P-11） | P1 | released |
| TK-505 M1：DSH 原生插件 packages/dsh-plugin（P-11） | P1 | released |
| TK-506 修复 costService 测试依赖真实时钟 | P0 | released |
| TK-507 docs: roadmap.md 补 P-11 阶段小结 | P2 | released |
| TK-508 未分配任务上的用户留言立即交给 architect 处理 | P0 | released |
| TK-509 修复：独占锁授给了挂起中的任务，任务不运行 | P0 | released |
| TK-510 同步各 remote 到 develop（scheduler 生成，12-16） | P1 | released |
| TK-511 主入口默认显示方式改为「对话分组」（D-99） | P1 | released |
| TK-512 右栏页签栏与收起按钮固定在顶部，每个页签加快捷键 | P0 | released |
| TK-513 修复压力段 #29（shortcuts-columns） | P0 | released |
| TK-514 reviewer 改用独立 worktree：在临时分支上合并验证，通过后快进主工作分支 | P0 | released |
| TK-515 同步各 remote 到 develop（scheduler 生成，12-17） | P1 | done |
| TK-516 修复：等待网络确认期间被反复「自动唤醒」，时间线刷屏 | P1 | released |
| TK-517 调查：triage 冷启动 / 预唤醒期间收到的用户输入没有转发 | P1 | released |
| TK-518 triage 回合结束仍未转发的用户输入，由 app 兜底转给 architect | P1 | released |
| TK-519 修复：新建项目时主工作分支不存在，基线分支写死 main | P0 | released |
| TK-520 建项目助手创建的项目，在主入口时间线最上方保留创建对话 | P1 | released |
| TK-521 项目归档：总览窗口加「归档」按钮，未提交改动先打包进压缩包 | P1 | released |
| TK-522 同步各 remote 到 develop（scheduler 生成，12-18） | P1 | released |
| TK-523 总览窗口显示已归档项目，带「恢复」按钮 | P1 | released |
| TK-524 归档前由项目 architect 与用户沟通打包 / 清理清单 | P1 | released |
| TK-525 Monitor 工作目录不存在时启动前自动重建，spawn 失败报出真实原因 | P1 | released |
| TK-526 dsh-plugin 声明 dsh.bundle，支持从 DSH 插件页安装（D-112） | P0 | released |
| TK-527 同步各 remote 到 develop（scheduler 生成，12-19） | P1 | merged |
| TK-528 triage 提示词与 Jev 路由：task-manager 改白名单 + 排除项等（D-113） | P1 | merged |
| TK-529 dsh-plugin README 补记 DSH Desktop 实测可用（D-112） | P2 | merged |
| TK-530 同步各 remote 到 develop（scheduler 生成，12-21） | P1 | done |
| TK-531 修复：主工作分支未检出时讨论定论入库失败（按需创建集成目录，长期不可用立即报错） | P0 | todo |
| TK-532 docs: roadmap.md 补到 TK-531、D-110 ~ D-113 | P2 | in_progress |
| TK-30（本机看板）自动更新启动超时先弹确认框：由用户选「回滚到上一版」还是「继续等待」，无人应答才自动回滚 | P0 | merged |
| TK-31（本机看板）右栏分页（一）：页签骨架——现有讨论 / 任务归为「看板」页，Git 移到独立的「Git」页，「文件」页占位 | P0 | merged |
| TK-32（本机看板）右栏分页（二）：「文件」页——集成目录文件树，点文件在详情面板预览；md / html 直接打开关联讨论 | P0 | merged |
| TK-37（本机看板）文本文件绑定讨论（二）：界面——文件预览增强（图片 / 纯文本 / 含不可见字符不可预览），讨论详情显示文本主题（代码视图、版本、对比） | P0 | merged |
| TK-46（本机看板）reviewer 迁到独立 worktree 后仍被「恢复对话」唤醒：迁移 / 提示词变更后一律以新会话启动，merge_defer 新流程给引导 | P1 | merged |
| TK-49（本机看板）triage / task-manager 的默认工作目录从仓库目录改为集成目录（旧项目自动迁移），提示词写明集成目录只读 | P1 | in_progress |

### 用户新增需求的设计决定（2026-11-13，设计方定，用户可推翻）

- architect 归 worker 组（第一个 worker）；infra 组为 triage、reviewer、task-manager、worker-manager。
- task-manager 默认模型 haiku，cwd 为主仓库（只读）；只做看板简单操作，不拆任务、不写代码/文档、不做 git 操作。
- `task_update` 新增 `priority`、`title` 参数；变更写入进展记录。
- 已有项目打开时缺少 task-manager 则自动补入配置（TK-64 之后提示词不含名单，其他会话无需重启，TK-115）。
- **发布模型**（D-2 定）：`develop` 是集成分支，`main` 是发布分支。发布只用 `scripts/release.sh [patch|minor|major]`（TK-23）：从 `main` 建 `release/v<版本>` → 合并 `develop` → 升级 `package.json` 版本号并提交 → install / lint / typecheck / test / build 全部通过 → `main` 快进到发布分支并打本地 tag。develop 只被快进、绝不产生新提交（TK-85）：发布分支合并 develop 得到合并提交 M 后立即把 develop 快进到 M（发布期间新合并的任务建立在 M 之上，不分叉）；main 快进并打 tag 后再把 develop 快进到 main，使 develop == main。develop 不是祖先（发布期间有新提交）、集成目录不干净或正在合并时不动 develop，只提示（发布仍成功）；同步期间创建 `.git/flagship-release.lock`，reviewer 见到则暂缓合并；`--no-sync-develop` 可跳过。**推送（TK-86）**：发布成功后脚本推送 `main:main` 与版本 tag 到 `git remote` 列出的全部远端（TK-313；按名字排序逐个推，某个远端失败不影响其他；`--remote` 可重复、只推指定的远端，不存在则发布前报错；`FLAGSHIP_PUSH_REMOTES` 列出每个远端的结果），这是仓库里唯一被授权的 push——不强推、不推 develop；某远端 main 不是祖先时该远端拒绝并报错；推送失败不回滚本地发布，退出码 3 并逐个远端提示重试；`--no-push` / `FLAGSHIP_RELEASE_PUSH=0` 跳过。agent 其余场景永不 push。界面一键发布（TK-20）调用该脚本，完成提示显示 develop 同步结果与推送状态。
- **"热加载"的实现方式**（D-2 定）：打包版无法热替换主进程，因此采用"自动构建 + 安装 + 重启"（TK-19）。agent 会话由 `claude --bg` 托管，不受影响；窗口和项目由 `openProjects` 恢复。安装前在构建目录跑检查，失败不装、不重试；安装前备份 `.Flagship.app.prev`；新版 90 秒内未写 `launch-ok` 则自动回滚（TK-30 起先抄启动日志末尾进守护日志，再弹系统确认框让用户选「继续等待」（再等 5 分钟，最多连续 3 次）或「回滚到上一版」（默认，Esc 与无人应答 120 秒同回滚）；弹框期间 `launch-ok` 出现即关框按成功收尾；e2e / 无 osascript / 非图形会话不弹框直接回滚，`update-failed.json` 的 `reason` 区分各路径）。**重启时机**：任一窗口的任一输入框有未提交内容、或有进行中的提交时不重启，并在输入框上方提示；全部干净后才重启。终端输入属于 claude 会话，不纳入判定。
- **worker 名字与专长**（TK-16）：名字即角色名（会话名 `<slug>-<名字>`），创建后不可改；`SessionConfig.kind='worker'` 标识 worker（旧的 `worker-N` 自动推断）；`taskFilter`（markdown）限定取任务范围，可修改，会话重启后生效。**（taskFilter 已由 [dispatch.md](dispatch.md) / D-32 废弃）**
- **任务指定执行者**（TK-17）：任务可选字段 `worker`；指定后只有该 worker 能 `task_claim`；由 architect 按专长指定，或由 task-manager 按用户指令指定。**（已由 [dispatch.md](dispatch.md) / D-32 废弃）**
- **@ 指名**（TK-29）：仍经 triage，不由 app 直接注入目标会话（避免往忙碌终端插字、保留转发记录）。app 解析 `@角色` 后以 `[to: ...]` 标记交给 triage，triage 原样转发、不做判断。
- **知会与提问分离**（TK-30）：`message_to_user` 只进时间线；`question_to_user` 自动新建 needs-user 讨论并在时间线显示提问卡片。凡需要用户回答的，一律走讨论。
- **agent memory**（TK-34）：按角色存于 `<dataDir>/projects/<slug>/memory/<role>.md`，不入仓库；只记持久性指令与约定；启动时注入提示词，用户在界面修改后通知该会话重读。
- **task-manager 例行走查**（TK-33）：由 app 定时注入走查事件（默认 30 分钟，看板无变化不发）；发现冲突交 architect 裁决，task-manager 不改任务。
- **`done` 状态**（TK-35）：仅用于从未进入 review 的无分支任务（发布、导入、调研等）。
