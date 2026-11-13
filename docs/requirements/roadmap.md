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

### A. 闭环可靠性（建议 P0）

flagship 用自己开发自己，闭环任何一环卡住都会让开发停摆。

- A1 **合并后自动更新运行中的 app 的提示**：develop 有新合并时，在界面提示"有可安装的新版本"，一键触发 `install-local.sh`（仍需用户确认）。[建议]
- A2 **会话异常的可见性**：会话离线、`session_hello` 自检不一致、长时间 busy 无输出等，在左栏和主入口明确告警（watchdog 的最小子集，不含自动修复）。[建议]
- A3 **消息投递可观测**：SendMessage 被扣住/失败无法被 app 感知，至少在任务长时间停留在 `review` / `claimed` 时提示用户。[建议]
- A4 **会话重启的上下文恢复**：会话被重建（`--resume` 失败、新建）后，自动注入"你是谁、手上有哪些任务"的恢复提示。[建议]

### B. reviewer 真正审查（建议 P1）[待定]

- B1 质量审查：合并前跑 `lint` / `typecheck` / `test`，失败打回并附输出。
- B2 策略一致性：对照 `docs/requirements/` 与已 `settled` 的讨论检查实现是否相悖。
- B3 打回原因结构化（冲突 / 检查失败 / 审查意见），任务详情中可见。

### C. watchdog 与 worker manager（建议 P1~P2）[待定]

- C1 watchdog：周期巡检会话状态、MCP 服务、worktree 脏状态、卡住的任务，异常 `post_to_user`；是否允许自动重启会话 [待定]。
- C2 worker manager：通过主入口指令增删 worker、改模型/env profile，对应 worktree 与会话的创建与回收。
- C3 界面上直接增删 worker（不经 agent）。

### D. 界面与体验（建议 P1）

- D1 主入口时间线：分页/搜索、按会话与事件类型过滤、未读定位。
- D2 任务详情：显示分支 diff 摘要、合并提交链接、进展记录时间线。
- D3 讨论详情：引用回复、`needs-user` 讨论的待答问题清单化。
- D4 系统通知：有 `needs-user` 讨论或合并失败时发 macOS 通知。
- D5 设置页：MCP 端口、env profile 管理（自定义供应商/模型映射）、默认模型。

### E. 多项目（建议 P2）[待定]

- E1 项目切换、项目归档/删除（含会话停止与 worktree 清理确认）。
- E2 对既有项目（非 flagship 自身）的创建流程打磨：仓库校验、主工作分支不存在时的处理、`.gitignore` / CLAUDE.md 检查。

### F. 工程与交付（建议 P2）

- F1 渲染层组件测试 / 端到端冒烟（Playwright + Electron）。
- F2 CI（本地 pre-commit 或 GitHub Actions）跑 lint / typecheck / test。
- F3 签名、公证、自动更新；Intel / 多平台。[待定]

## 3. 待澄清问题

见 D-1 讨论中的编号问题清单（Q1~Q8）。答复后在本节记录结论，并据此拆解任务。

## 4. 结论记录

（尚无）
