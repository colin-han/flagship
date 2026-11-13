# Flagship MVP0 设计

> 总体需求见 `docs/requirements/overview.md`。本文只描述 MVP0。
> 标注 **[用户定]** 的是用户明确拍板的；标注 **[设计方定]** 的是设计时代为决定、用户可推翻的；其余为由需求直接推出的内容。

## 1. 目标与动机

MVP0 的唯一目标：**在 app 中创建 flagship 项目（仓库即本仓库 `~/projects/flagship`），并让它足以驱动 flagship 自身的后续开发。** 之后的功能都由 flagship 里的 agent 团队开发。

MVP0 必须跑通的闭环 **[用户定]**：

1. 用户和 architect 讨论需求；
2. architect 拆分任务；
3. worker（默认创建一个）认领并完成任务；
4. 最简 reviewer：无冲突则直接合并回主工作分支；有冲突则打回 worker，worker 合并主分支解决冲突后再次提交。

### 成功标准

- 在 app 中填写表单创建 flagship 项目后，triage / architect / worker-1 / reviewer 四个会话自动启动并在左侧列表显示忙闲状态。
- 在主入口输入需求相关内容，triage 转给 architect；architect 的回复、创建/更新的话题与任务在主入口时间线中可见。
- architect 能维护 `requirement` 话题与 `docs/requirements/` 文档，并创建任务。
- worker-1 认领任务、在自己的 worktree 中建任务分支、实现、提交、请求合并。
- reviewer 对无冲突分支完成合并（`develop` 上出现合并提交），任务状态变为 merged；对有冲突分支 abort 并打回，worker 收到冲突文件列表。
- 用户可在左侧点任一会话，看到它的实时终端并直接输入。
- 右侧三段（讨论 / 任务 / Workers）实时反映状态，点击可滑出详情面板，markdown 正确渲染；讨论详情可回复。
- 退出并重启 app，所有 agent 会话不中断，app 重新挂载上它们。

## 2. 范围

### 包含

- 项目创建（表单）与项目列表（数据模型支持多项目；MVP0 只要求 flagship 一个项目可用）。
- worktree 管理：按配置为各会话创建 worktree 与分支。
- 四个会话：triage、architect、worker-1、reviewer。
- discussion list、task list（app 内服务 + MCP 工具 + 界面）。
- 主入口、session 列表、终端视图、右栏三段、详情面板。

### 不包含（MVP0 非目标）

- watchdog；
- worker manager（worker 按项目配置固定创建；增删 worker 需改配置后重建，MVP0 不提供界面）；
- reviewer 的质量审查与"与已定策略是否冲突"检查；
- macOS 以外平台；代码签名/公证；自动更新；
- 系统级通知；
- 完善的多项目体验。

### 反目标（做成这样即算失败）

- app 重启/崩溃导致 agent 会话丢失或中断（flagship 要开发自己，app 会被频繁重启）。
- 消息因为会话权限模式不一致被扣住而静默丢失。
- 讨论、任务等看板数据的频繁写入污染 git 历史。

## 3. 技术选型 [设计方定，用户已将选型交给设计方]

- **Electron + React + TypeScript**，构建用 electron-vite；终端渲染 xterm.js，PTY 用 node-pty。理由：PTY 生态最成熟，全栈单一语言。
- 包管理：`volta run yarn`；lint：ESLint（`volta run yarn lint` 必须 0 error）；禁止 `any`。
- 测试：vitest（main 进程的存储、git、会话管理逻辑）。
- markdown 渲染：react-markdown + remark-gfm。
- 当前环境：node v26.9.0、volta 2.0.2、Claude Code 2.1.323、tmux 已安装。

## 4. 架构

```
┌──────────────────── Electron main ────────────────────┐
│ ProjectStore   项目配置（JSON）                         │
│ BoardStore     讨论 / 任务（markdown + frontmatter）     │
│ EventLog       事件流（events.jsonl）→ 主入口时间线       │
│ GitService     worktree / 分支 管理                     │
│ SessionManager 启停 claude 后台会话、轮询状态、PTY 挂载   │
│ McpServer      本地 HTTP MCP 服务，供各会话调用           │
└───────────────┬───────────────────────────────────────┘
                │ IPC
┌───────────────▼──────── renderer (React) ─────────────┐
│ 左：项目 + 会话列表 │ 中：主入口 / 终端 │ 右：三段 + 详情 │
└───────────────────────────────────────────────────────┘
          ▲ attach (PTY)                ▲ MCP (HTTP)
   claude --bg 会话：triage / architect / worker-1 / reviewer
          └──────── 会话之间：Claude Code 原生 SendMessage ────────┘
```

### 4.1 会话托管 [设计方定，已做探针验证]

- 每个 agent 会话以 Claude Code 原生后台会话启动：
  `claude --bg -n <项目slug>-<角色> --model <模型> --permission-mode bypassPermissions --mcp-config <文件> --append-system-prompt-file <角色提示词>`（具体参数由实现确认），cwd 为该会话的 worktree。
- 会话由 Claude Code 托管，**不随 app 退出而终止**；app 启动时用 `claude agents --json` 按名称找回会话（该命令返回 `id / sessionId / name / status(busy|idle) / cwd`），并持久化 `sessionId` 以便丢失时 `--resume` 重建。
- 忙闲状态：轮询 `claude agents --json`（约 2s 一次），不需要 hook。
- 终端视图：node-pty 运行 `claude attach <id>`，输出接到 xterm.js。
- **需在第一个实现任务中验证**：`claude attach` 在 node-pty 中能否稳定渲染、能否长期保持挂载、能否被多次/同时挂载、如何 detach 而不终止会话。**若不满足，回退方案为 tmux 托管**（`tmux new-session -d` 中运行 `claude`，app 用 node-pty 运行 `tmux attach`；状态改用 Claude Code hooks 上报）。回退由实现方自行决定，无需再问用户。回退后消息层不变：tmux 中运行的交互式 claude 会话同样是 SendMessage 的可达对象（2026-11-13 的 ListAgents 中已见 tmux 内的交互会话作为 peer 列出），「app 只往 triage 注入」的约束保持不变。
- 已验证（2026-11-13 探针）：`claude --bg -n flagship-probe` 可启动；`claude agents --json` 能列出并给出 idle 状态；`claude logs`、`claude stop` 可用。

### 4.1.1 会话环境变量隔离 [用户要求，已实测]

背景：用户在 lupin 中遇到 tmux 服务端继承第一个启动者的环境（DeepSeek 的 `ANTHROPIC_*`），导致后续会话串台、`--model opus` 实际跑到第三方模型。flagship 未来要支持**不同会话使用不同环境变量**（不同供应商/profile/模型映射）。

2026-11-13 实测结论：

1. **`claude --bg` 与 tmux 有同样的问题**：后台会话由一个常驻守护进程（`/tmp/cc-daemon-<uid>/…/control.sock`）托管，**会话环境继承自守护进程，而守护进程环境来自第一个拉起它的调用者**。实验：依次以 `X=first`、`X=second`、不设 X 启动三个 `--bg` 会话，三者读到的都是 `X=first`。守护进程在最后一个后台会话结束后退出，下一次调用重新拉起——谁先调用谁决定环境，app 无法控制（用户可能在任意终端、任意 profile 下先起过后台会话）。
2. **`--settings '{"env":{...}}'` 可以按会话覆盖**：同一守护进程下，带 `--settings` env 的会话读到的是自己注入的值，不受守护进程影响。
3. **置空/覆盖能中和被污染的变量**：进程环境带有无效的 `ANTHROPIC_BASE_URL=http://127.0.0.1:9` 时，`claude -p` 不覆盖则卡死失败；用 `--settings` env 把它置为 `""` 或官方地址后均正常返回。
4. 从 Claude Code 会话内部启动时，父会话的 `CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_MESSAGING_*`、`CLAUDE_PROFILE` 等变量也会被带入（实测出现 `--session-id` 被忽略的告警，且这些会话启动失败）。

设计要求：

- **每个会话有一个"环境配置"（env profile）**：项目配置中每个会话可指定 profile；profile 是一组显式的键值，包括要**置空**的键。MVP0 内置一个 `claude-official` profile：将 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_API_KEY`、`ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`、`ANTHROPIC_SMALL_FAST_MODEL`、`CLAUDE_CODE_USE_BEDROCK`、`CLAUDE_CODE_USE_VERTEX` 等全部显式置空（具体键清单由实现方对照 Claude Code 文档补全）。
- **启动会话时，profile 一律通过 `--settings` 的 `env` 注入**，不依赖进程环境；同时 app 自身调用 `claude` 时使用最小化的干净环境（`HOME/USER/PATH/TERM/LANG` + 必要项），剥离所有 `CLAUDE_*`、`ANTHROPIC_*`。
- **启动自检**：会话的角色提示词要求第一件事调用 MCP `session_hello`，上报 `env | grep -E '^(ANTHROPIC|CLAUDE_CODE_USE)'` 的结果（敏感值只报是否存在，不报内容）与当前模型；app 比对 profile，不一致则在会话列表标红并在主入口告警，**失败要响，不静默继续**。
- **会话固定环境**（final review C2）：从 Finder/`open` 启动时进程 PATH 只有 `/usr/bin:/bin:/usr/sbin:/sbin` 且通常无 LANG。app 启动时以登录交互 shell（`$SHELL -ilc`，5 秒超时）解析一次 `PATH`、`LANG` 与代理变量（`HTTPS_PROXY/HTTP_PROXY/NO_PROXY/ALL_PROXY` 大小写），用于所有 `claude` 调用的干净环境，并作为固定条目注入每个会话的 `--settings` env（profile 的 clear/set 优先；不参与启动自检）。解析失败回退进程环境并在界面报错；LANG 缺失时补 `en_US.UTF-8`。数据目录 `settings.json` 可用 `"sessionEnv": {"KEY": "value"}` 覆盖/追加这些固定条目——**只放非敏感值**（禁止 `ANTHROPIC_*`/`CLAUDE_*` 及名称含 TOKEN/SECRET/KEY/PASSWORD 的键，app 会拒绝启动）。
- token 类变量（若某 profile 需要）只能来自 `.env.local` 或系统钥匙串，不写入项目配置文件、不进 git。
- 若采用 tmux 回退：使用 app 专属的 tmux 服务端（`tmux -L flagship-<slug>`，由 app 以干净环境拉起），每个会话命令前加 `env -u … KEY=…` 应用 profile；`--settings` env 注入同样保留，作为双保险。
- 注意：`claude rm <id>` 会尝试删除该会话的 worktree，app 管理的 worktree 不得交给 `claude rm` 处理；停止会话只用 `claude stop`。

### 4.2 权限模式 [用户定]

- 项目内所有 agent 会话统一用 **bypassPermissions**。
- 原因（探针实测）：SendMessage 在收发双方权限模式不一致时，消息被接收方扣住等待人工批准，无人批准则过期丢失。
- 为保险，同时在会话 settings 中设置 `crossSessionInbound: "accept"`（实现时确认该设置的确切名称/位置，以 Claude Code 实际提示为准）。

### 4.3 目录信任 [需实现验证]

- 新目录首次启动会话会被 "Workspace not trusted" 拦下（探针实测：`claude --bg` 直接报错退出）。
- app 创建 worktree 后必须让该目录处于已信任状态。可选做法：确认 Claude Code 是否继承父目录信任（若是，将 worktree 根目录信任一次即可）；或通过 Claude Code 支持的方式预置信任。实现方选择可行且不破坏用户全局配置的方案；**禁止**用不受支持的方式改坏 `~/.claude.json`（修改前需备份并只改目标字段）。

### 4.4 消息路径 [设计方定]

| 方向 | 方式 |
|---|---|
| 会话 ↔ 会话 | Claude Code 原生 `SendMessage`（按会话名寻址，Claude Code 自带排队，在接收方下一个工具回合/空闲时送达） |
| 用户 → triage（主入口输入） | app 把输入写入 triage 会话的 PTY（即 triage 的用户输入） |
| app → 会话（如：用户在讨论面板回复） | app 把一条结构化事件写入 triage 的 PTY（如 `[flagship-event] 用户回复了 D-1：...，订阅者：flagship-architect`），由 triage 用 SendMessage 转给订阅者。**app 只有 triage 这一个注入点** |
| 会话 → app | MCP 工具（讨论、任务、合并请求、发往主入口的消息），落盘并推送到界面 |

会话名约定：`<项目slug>-<角色>`，如 `flagship-triage`、`flagship-architect`、`flagship-worker-1`、`flagship-reviewer`。

## 5. 数据

### 5.1 存放位置 [设计方定]

- 看板数据存于 app 数据目录：`~/Library/Application Support/Flagship/projects/<slug>/`
  - `project.json`：项目配置
  - `discussions/D-<n>-<slug>.md`
  - `tasks/TK-<n>-<slug>.md`
  - `merge-requests/MR-<n>.md`（或作为任务字段，实现方定）
  - `events.jsonl`：主入口时间线事件
  - `sessions.json`：会话名 → sessionId / worktree / 模型
- **只有需求文档进 git**（主工作分支的 `docs/requirements/`），避免看板高频写入污染 git 历史。
- 所有写入经同一写入层：文件锁 + 原子替换（参考 coord-team 的 `board_store.py`）。

### 5.2 项目配置

```jsonc
{
  "slug": "flagship",
  "name": "Flagship",
  "repoPath": "/Users/kejinghan/projects/flagship",
  "mainBranch": "develop",         // [用户定] flagship 接管后主工作分支为 develop
  "goal": "<markdown>",
  "worktreeRoot": "/Users/kejinghan/projects/flagship-worktrees", // 默认 <repo父目录>/<repo名>-worktrees
  "sessions": [
    { "role": "triage",    "model": "haiku",  "cwd": "repo" },
    { "role": "architect", "model": "opus",   "cwd": "worktree" },
    { "role": "worker-1",  "model": "sonnet", "cwd": "worktree" },
    { "role": "reviewer",  "model": "sonnet", "cwd": "integration" }
  ]
}
```

- 默认模型为设计方定，可在创建表单中修改。
- triage 的 cwd 是主仓库目录，只读，不改文件、不切分支。
- reviewer 的 cwd 是**集成目录**：检出主工作分支的那个目录。若主工作分支已在主仓库目录检出，就用主仓库目录；否则 app 为其创建 `<worktreeRoot>/integration` worktree 检出主工作分支。flagship 项目中主仓库目录 `~/projects/flagship` 留给用户自己使用（检出 `main`），reviewer 在 `flagship-worktrees/integration`（检出 `develop`）中合并 [设计方定，依据用户「主工作分支用 develop」]。
- architect 与 worker-1 各自一个 worktree：`<worktreeRoot>/<角色>`。

### 5.3 讨论话题

```markdown
---
id: D-1
title: requirement
status: needs-user | discussing | settled
createdBy: flagship-architect
subscribers: [flagship-architect]
linkedDocs: [docs/requirements/overview.md]
createdAt: ...
updatedAt: ...
---
（正文：问题陈述）

## 讨论记录
### 2026-11-13 10:00 · flagship-architect
...
### 2026-11-13 10:05 · user
...
```

- 项目创建时自动创建 `D-1 requirement`，关联 `docs/requirements/`，订阅者为 architect，永不归档。
- 状态 `needs-user` 的话题在右栏和主入口置顶/高亮。

### 5.4 任务

```markdown
---
id: TK-1
title: ...
status: todo | claimed | in_progress | review | rejected | merged | cancelled
priority: P0 | P1 | P2
createdBy: flagship-architect
assignee: flagship-worker-1
branch: task/TK-1-<slug>
---
## 背景
## 要做什么
## 验收条件
## 进展记录
```

生命周期：`todo → claimed → in_progress → review → merged`；冲突打回：`review → rejected → in_progress → review`。

## 6. MCP 工具（McpServer）

每个会话的 MCP 配置携带自身身份（如 URL 中带会话名 + 随机 token），服务端据此记录 `author`。工具（命名可由实现微调）：

- 讨论：`discussion_create(title, body, needsUser)`、`discussion_reply(id, body, status?)`、`discussion_get(id)`、`discussion_list(status?)`、`discussion_subscribe(id)`
- 任务：`task_create(title, body, priority)`、`task_list(status?)`、`task_get(id)`、`task_claim(id)`、`task_update(id, status?, note?)`
- 合并：`merge_request(taskId)`（worker 调用，任务转 review）、`merge_result(taskId, merged: boolean, conflicts?: string[], note?)`（reviewer 调用）
- 主入口：`post_to_user(markdown)`（任一会话向用户说话，显示在主入口时间线）
- 需求文档路径查询：`project_info()`（返回项目目标、主分支、会话名单、关联文档路径）

每次工具调用写入 `events.jsonl` 并推送到界面。**通知由 agent 自己用 SendMessage 完成**，例如 worker 调 `merge_request` 后 SendMessage `flagship-reviewer`；architect 建完任务 SendMessage 空闲 worker。这些约定写进角色提示词。

## 7. 角色提示词（随 app 打包的 markdown）

每个角色一份，启动时通过 `--append-system-prompt-file`（或首条消息）注入。要点：

- **公共**：你是 flagship 项目 `<slug>` 的 `<角色>`；会话名单；用 MCP 工具操作讨论/任务；用 SendMessage 与其他会话沟通；需要用户确认的事建讨论话题而不是在终端里问；所有产出用 markdown；遵守仓库 CLAUDE.md。
- **triage**：只做分诊，不做实质工作；用户输入默认转给 architect，明确指名的转给对应会话；处理 `[flagship-event]` 事件并转给订阅者；简短告知用户转给了谁（`post_to_user`）。
- **architect**：负责需求讨论、维护 `D-1 requirement` 与 `docs/requirements/`、架构决策、任务拆解；文档修改与代码一样走任务分支 + 合并请求；项目创建后的第一件事是根据项目目标起草/完善 `docs/requirements/` 并在 D-1 中列出待澄清问题。
- **worker**：空闲时 `task_list` 挑选任务并 `task_claim`；从主工作分支最新提交切 `task/TK-<n>-<slug>` 分支；完成后提交（遵守 lint、禁止 `--no-verify` / `git add -f`）、`merge_request`、SendMessage reviewer；被打回时合并主工作分支解决冲突后重新提交。不 push，不切换主分支，不做破坏性 git 操作。
- **reviewer（最简版）**：收到合并请求后，在集成目录（必须是干净工作区、处于主工作分支）执行 `git merge --no-ff <分支>`；成功则 `merge_result(merged=true)`；冲突则 `git merge --abort`、`merge_result(merged=false, conflicts)`，并 SendMessage worker 列出冲突文件。MVP0 不做质量审查。

## 8. 界面

参考线框（已与用户确认布局，右栏选定"三段堆叠"）：

- **左栏**：项目切换（下拉）+ 会话列表。顶部"★ 主入口"带未读/待回复徽标；其下各会话显示忙闲点（busy/idle/离线）与模型名；底部"＋ 新项目"。会话项右键/按钮：启动、停止、重启。
- **中栏**：
  - 主入口：时间线（用户输入、triage 转发说明、`post_to_user` 消息、讨论/任务/合并事件；事件可点击打开详情）+ 底部输入框（写入 triage PTY）。
  - 会话视图：xterm.js 实时终端，可直接输入。
- **右栏**：讨论 / 任务 / Workers 三段可折叠堆叠；每段内"需要用户参与"的条目置顶（讨论 `needs-user`；任务被打回、待合并等可视为关注项）。点击条目从右侧滑出详情面板：
  - 讨论：markdown 渲染 + 底部回复框（回复写入话题并经 triage 通知订阅者）；可改状态。
  - 任务：markdown 渲染 + 状态、分支、负责人。
  - Worker：模型、worktree、分支、当前任务、"打开会话"按钮。
- **新项目表单**：名称、slug、仓库路径（目录选择）、主工作分支、项目目标（markdown）、worktree 根目录、各会话模型。提交后：校验仓库与分支 → 创建 worktree → 预置信任 → 创建 `D-1 requirement` → 启动四个会话 → 进入项目主界面。

## 9. 自举（bootstrap）

- MVP0 本身由当前协作方式（非 flagship）实现。
- **运行中的 flagship 不应从会被 agent 修改的工作目录直接运行**：日常使用打包后的 `.app`（`electron-builder` 产出 macOS 包，安装到 `/Applications` 或固定目录），开发调试才用 dev 模式。这样 reviewer 合并代码不会改动正在运行的 app。
- 仓库当前分支为 `master` 且无提交；首次提交前改名为 `main`。MVP0 实现期间在 `main` 上开发；**切换时机**：第 1 节成功标准全部达成 [设计方定]。切换时从 `main` 创建 `develop`，flagship 项目以 `develop` 为主工作分支 [用户定]；之后 `develop` → `main` 的发布由用户手动进行。
- **更新运行中的 app**：MVP0 由用户手动打包并覆盖安装；仓库提供 `scripts/install-local.sh`（在临时目录检出指定分支 → 构建 → 安装），不在任何 agent 的工作目录中构建 [设计方定]。
- **dev 与正式版隔离**：dev 模式使用独立数据目录（`~/Library/Application Support/Flagship-dev`）、会话名前缀（`flagship-dev-<角色>`）与 MCP 端口，与正式版互不干扰；app 单实例锁按数据目录生效 [设计方定]。
- **MCP 端口**：固定端口（默认值由实现定，可在设置中修改），不自动顺延——会话生命周期长于 app，启动时写入的端口必须稳定 [设计方定]。

## 10. 留给实现方的决定

- electron-vite 项目结构、状态管理库、样式方案、具体 UI 视觉。
- MCP 服务实现方式（官方 TypeScript SDK 的 Streamable HTTP 传输为首选）与默认端口值。
- 4.1 的 attach 验证与 tmux 回退。
- 4.3 的信任预置方案。
- 合并请求是独立文件还是任务字段。
- 事件时间线的分页与保留策略。
