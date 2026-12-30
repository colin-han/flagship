# Flagship MVP0 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一个 macOS Electron 桌面 app：能创建 flagship 项目，自动拉起 triage / architect / worker-1 / reviewer 四个 Claude Code 后台会话，提供讨论/任务看板（MCP + 界面）、主入口、会话终端视图，跑通"讨论需求 → 拆任务 → worker 实施 → 最简 reviewer 合并/打回"闭环。

**Architecture:** Electron main 进程持有全部状态与副作用（项目/看板 markdown 存储、git worktree、claude 会话生命周期、PTY 挂载、本地 HTTP MCP 服务），通过 IPC 推给 React renderer。agent 会话是 `claude --bg` 后台会话（环境变量经 `--settings` env 按会话注入），会话之间用 Claude Code 原生 SendMessage，会话到 app 走 MCP，app 到会话只经 triage 的 PTY。

**Tech Stack:** Electron + electron-vite + React 18 + TypeScript；xterm.js + node-pty；`@modelcontextprotocol/sdk`（Streamable HTTP）+ zod；gray-matter；react-markdown + remark-gfm；proper-lockfile；vitest；ESLint（typescript-eslint）；electron-builder。

**Spec:** `docs/superpowers/specs/2026-11-13-flagship-mvp0-design.md`（总体需求：`docs/requirements/overview.md`）

## Global Constraints

- 包管理一律 `volta run yarn …`；每次改代码后跑 `volta run yarn lint`，0 error 才能继续；禁止 `any`。
- 禁止 `git commit --no-verify`、禁止 `git add -f`；`git add` 写明确路径。
- token 类变量只能放 `.env.local`（已在 `.gitignore`），提供 `.env.local.example`；`.env` 只放非敏感配置。
- MVP0 实现期间在 `main` 分支开发；flagship 项目接管后主工作分支为 `develop`。
- 所有 agent 会话 `--permission-mode bypassPermissions`，settings 中 `"crossSessionInbound": "accept"`。
- 会话名：正式版 `<slug>-<role>`，dev 版 `<slug>-dev-<role>`（如 `flagship-triage` / `flagship-dev-triage`）。
- 数据目录：正式版 `~/Library/Application Support/Flagship`，dev 版 `~/Library/Application Support/Flagship-dev`；单实例锁按数据目录生效。
- MCP 端口固定、不自动顺延：正式版默认 `47821`，dev 版默认 `47822`，可在 `settings.json`（数据目录下）修改。
- app 调用 `claude` 时只传最小环境（`HOME USER PATH TERM LANG SHELL`），剥离一切 `CLAUDE_*` / `ANTHROPIC_*`；会话的环境由 env profile 经 `--settings` 的 `env` 注入，`clear` 中的键注入为 `""`。
- 停止会话只用 `claude stop`，**永不调用 `claude rm`**（它会删 worktree）。
- 看板数据（讨论/任务/事件）只存数据目录，不进 git；只有 `docs/requirements/` 进 git。
- 所有看板写入经同一写入层：文件锁 + 写临时文件后 rename。
- 界面文案用中文；讨论/任务正文为 markdown，展示时渲染。
- 失败要响：环境自检不一致、会话启动失败、git 校验失败都必须在界面显式报错，不静默降级。

## Review Focus

1. **app 重启时会话仍在运行** → 按名称找回并重新挂载，不得重复启动同名会话（Task 8 测试 `reconcile does not start sessions that are alive`）。
2. **两个会话并发写看板**（同时 `task_create`）→ 编号唯一、两条都落盘（Task 4 测试 `concurrent creates get unique ids`）。
3. **app 自身进程环境被污染**（带 `ANTHROPIC_BASE_URL`、`CLAUDE_CODE_SESSION_ID`）→ 传给 `claude` 的环境里没有这些键，且 settings env 把 profile 的 clear 键置空（Task 7 测试 `cleanEnv strips CLAUDE_ and ANTHROPIC_`）；会话自检上报不一致时标红告警（Task 8 测试 `hello mismatch marks session envOk=false and logs event`）。
4. **两个 worker 抢同一个任务** → 第二个 `task_claim` 被拒绝并返回明确错误（Task 4 测试 `second claim is rejected`）。
5. **创建项目时主工作分支不存在 / worktree 路径已被占用** → 明确报错且不留下半成品；同一项目重复初始化时复用已存在且分支正确的 worktree（Task 6 测试 `missing main branch throws`、`existing worktree on expected branch is reused`、`path occupied by non-worktree throws`）。

---

## 文件结构

```
package.json, electron.vite.config.ts, tsconfig.json, tsconfig.node.json, tsconfig.web.json,
eslint.config.mjs, vitest.config.ts, electron-builder.yml, .env.local.example
resources/prompts/{common,triage,architect,worker,reviewer}.md   角色提示词
scripts/install-local.sh                                          临时目录构建并安装
scripts/spikes/attach-spike.ts                                    Task 2 探针（保留作记录）
docs/superpowers/notes/2026-11-13-session-hosting-spike.md        Task 2 结论
src/shared/types.ts          全部跨进程类型
src/shared/ipc.ts            IPC 通道名与 preload API 类型
src/main/index.ts            app 启动、单实例锁、窗口
src/main/paths.ts            数据目录、会话名前缀、端口（dev/prod）
src/main/store/atomicFile.ts 锁 + 原子写
src/main/store/markdownDoc.ts frontmatter 读写
src/main/store/projectStore.ts
src/main/store/boardStore.ts 讨论、任务（含状态机）
src/main/store/eventLog.ts
src/main/git/gitService.ts
src/main/session/envProfile.ts
src/main/session/claudeCli.ts
src/main/session/trust.ts
src/main/session/sessionManager.ts
src/main/session/ptyHub.ts
src/main/mcp/mcpServer.ts
src/main/mcp/tools.ts
src/main/project/createProject.ts
src/main/project/triageBridge.ts   app→triage 注入
src/main/ipc.ts
src/preload/index.ts
src/renderer/{index.html,main.tsx,App.tsx,store.ts,attention.ts}
src/renderer/components/{Sidebar,MainEntry,TerminalView,RightPanel,DetailDrawer,Markdown,NewProjectForm}.tsx
tests/main/**  tests/renderer/**   (vitest，路径镜像 src)
```

## 核心类型（Task 3 定义于 `src/shared/types.ts`，后续任务一律使用）

```ts
export type CwdKind = 'repo' | 'worktree' | 'integration';
export interface SessionConfig { role: string; model: string; cwd: CwdKind; envProfile: string }
export interface ProjectConfig {
  slug: string; name: string; repoPath: string; mainBranch: string; goal: string;
  worktreeRoot: string; sessions: SessionConfig[];
}
export interface EnvProfile { name: string; set: Record<string, string>; clear: string[] }

export type DiscussionStatus = 'needs-user' | 'discussing' | 'settled';
export interface Discussion {
  id: string; title: string; status: DiscussionStatus; createdBy: string;
  subscribers: string[]; linkedDocs: string[]; createdAt: string; updatedAt: string;
  body: string; // 问题陈述 + "## 讨论记录" 及其下全部条目
}
export type TaskStatus = 'todo' | 'claimed' | 'in_progress' | 'review' | 'rejected' | 'merged' | 'cancelled';
export type Priority = 'P0' | 'P1' | 'P2';
export interface Task {
  id: string; title: string; status: TaskStatus; priority: Priority; createdBy: string;
  assignee?: string; branch?: string; conflicts?: string[]; createdAt: string; updatedAt: string; body: string;
}
export type EventKind =
  | 'user_input' | 'routed' | 'post_to_user'
  | 'discussion_created' | 'discussion_replied' | 'discussion_status'
  | 'task_created' | 'task_updated' | 'merge_requested' | 'merge_result'
  | 'session_started' | 'session_status' | 'session_env_mismatch' | 'error';
export interface FlagshipEvent { seq: number; ts: string; actor: string; kind: EventKind; ref?: string; text: string }

export type SessionStatus = 'busy' | 'idle' | 'offline' | 'starting' | 'failed';
export interface SessionRuntime {
  name: string; role: string; model: string; cwd: string;
  bgId?: string; sessionId?: string; status: SessionStatus; envOk?: boolean; error?: string;
}
export interface AgentListEntry { // `claude agents --json` 一行
  id: string; sessionId: string; name?: string; cwd: string; kind: string;
  pid?: number; status?: string; state?: string;
}
```

任务状态机（Task 4 实现为 `ALLOWED_TRANSITIONS`）：
`todo→claimed`、`claimed→in_progress`、`in_progress→review`、`review→merged`、`review→rejected`、`rejected→in_progress`、`rejected→review`，以及除 `merged` 外任意状态 `→cancelled`。

---

### Task 1: 项目脚手架

**Files:**
- Create: `package.json`, `electron.vite.config.ts`, `tsconfig*.json`, `eslint.config.mjs`, `vitest.config.ts`, `.env.local.example`, `src/main/index.ts`, `src/preload/index.ts`, `src/renderer/index.html`, `src/renderer/main.tsx`, `src/renderer/App.tsx`
- Test: `tests/smoke.test.ts`

**Interfaces:**
- Produces: scripts `dev`、`build`、`lint`、`lint:fix`、`test`、`typecheck`、`dist`；路径别名 `@shared/*` → `src/shared/*`（main/preload/renderer/vitest 均可用）。

- [ ] **Step 1:** 用 electron-vite 的 react-ts 模板结构手工搭建（不要把模板仓库整体拷入，去掉示例资源）；依赖装 `electron electron-vite react react-dom typescript vite @vitejs/plugin-react vitest eslint typescript-eslint eslint-plugin-react-hooks`。`postinstall` 跑 `electron-builder install-app-deps`（为后续 node-pty 原生模块做准备）。
- [ ] **Step 2:** ESLint 规则至少包含 `@typescript-eslint/no-explicit-any: error`。`.env.local.example` 写一行注释说明 token 只放 `.env.local`（MVP0 暂无必填 token）。
- [ ] **Step 3: 写冒烟测试** `tests/smoke.test.ts`：`expect(1 + 1).toBe(2)`，并 import 一个 `@shared` 下的常量（如 `src/shared/version.ts` 导出 `APP_NAME = 'Flagship'`）断言其值，验证别名在 vitest 中可用。
- [ ] **Step 4: 验证**：`volta run yarn test` PASS；`volta run yarn lint` 0 error；`volta run yarn typecheck` 通过；`volta run yarn dev` 弹出标题为 "Flagship" 的空窗口（手动确认后关闭）。
- [ ] **Step 5: 提交** `git add` 上述文件 + `yarn.lock`，`git commit -m "chore: electron-vite 脚手架"`。

### Task 2: 会话托管探针（决定 `--bg` 还是 tmux）

**Files:**
- Create: `scripts/spikes/attach-spike.ts`, `docs/superpowers/notes/2026-11-13-session-hosting-spike.md`

**Interfaces:**
- Produces: 结论文档中的 `HOSTING=bg|tmux`、`TRUST=<方案>`、`INPUT=<向 TUI 提交输入的字节序列>`、`ALIVE=<判定会话存活的字段规则>`，Task 7/8/11 按结论实现。

脚本用 node-pty（以 Task 7 规定的最小环境 + `--settings` env 启动），逐项验证并把观测写进结论文档：

- [ ] **Step 1: attach 渲染与输入**：`claude --bg -n flagship-spike-a --model haiku …` 启动后，node-pty（cols 120, rows 40）运行 `claude attach <id>`；确认输出可被 xterm 序列正常渲染（把原始输出存到 scratchpad 并用 `@xterm/headless` 回放取最后屏幕文本）；向 PTY 写入 `"回复 PONG\r"`，确认会话产生 PONG。若单个 `\r` 不能提交多行文本，测试 bracketed paste（`\x1b[200~…\x1b[201~\r`），记录可用序列为 `INPUT`。
- [ ] **Step 2: detach 不杀会话**：kill 掉 node-pty 进程后，`claude agents --json` 中该会话仍存活；再次 attach 能继续交互。
- [ ] **Step 3: 多次挂载**：同时两个 node-pty attach 同一会话，记录行为（是否互斥/踢掉前一个）。若互斥，ptyHub 设计为"每会话一个常驻 attach，多视图共享"——这本来就是 Task 11 的设计，不构成回退理由。
- [ ] **Step 4: 存活判定**：对 运行中 / 回合结束 / `claude stop` 后 三种状态记录 `claude agents --json` 与 `--all` 的字段，写出 `ALIVE` 规则（预期：带 `pid` 的为存活）。
- [ ] **Step 5: 信任**：在一个全新的 git worktree 目录（`$TMPDIR/flagship-trust-*`）启动 `--bg` 会话，确认是否被 "Workspace not trusted" 拦下；验证 (a) 父目录已信任时子目录是否继承；(b) `--settings` 或命令行是否有跳过信任的受支持方式；(c) 备选：在 `~/.claude.json` 的 `projects[<abs path>].hasTrustDialogAccepted = true`（先备份，仅改该字段）。按优先级 a→b→c 选第一个可行的写成 `TRUST`。
- [ ] **Step 6: 判定**：Step 1/2 都通过 → `HOSTING=bg`；否则 `HOSTING=tmux`（`tmux -L flagship-<slug>`，以最小环境拉起服务端，命令前 `env -u … KEY=…`），并在结论文档写明 Task 7/8/11 的对应改动。清理所有 `flagship-spike-*` 会话（只用 `claude stop`）。
- [ ] **Step 7: 提交** `git commit -m "docs: 会话托管探针结论"`（含脚本与结论文档）。

### Task 3: 共享类型与写入层

**Files:**
- Create: `src/shared/types.ts`（内容见上文"核心类型"）, `src/main/store/atomicFile.ts`, `src/main/store/markdownDoc.ts`
- Test: `tests/main/store/atomicFile.test.ts`, `tests/main/store/markdownDoc.test.ts`

**Interfaces:**
- Produces:
  - `withLock<T>(lockTarget: string, fn: () => Promise<T>): Promise<T>`（proper-lockfile，目标文件不存在时锁其目录下的 `.lock` 文件）
  - `writeFileAtomic(path: string, content: string): Promise<void>`（同目录写 `.<name>.tmp-<pid>-<rand>` 后 rename）
  - `parseDoc<T>(text: string): { meta: T; body: string }`、`serializeDoc<T extends object>(meta: T, body: string): string`（gray-matter）

- [ ] **Step 1: 写失败测试**
  - `writeFileAtomic replaces content and leaves no tmp files`：写两次，读回第二次内容，目录内无 `.tmp-` 文件。
  - `withLock serializes concurrent critical sections`：`Promise.all` 20 个任务，每个读计数文件→`await sleep(1)`→写 +1，最终值为 20。
  - `serializeDoc/parseDoc round-trip`：meta `{ id: 'D-1', subscribers: ['a','b'] }`、body 含 `## 讨论记录\n### x` 的往返相等。
- [ ] **Step 2:** `volta run yarn test tests/main/store` → FAIL（模块不存在）。
- [ ] **Step 3:** 实现三个模块。
- [ ] **Step 4:** 测试 PASS，lint 0 error。
- [ ] **Step 5: 提交** `git commit -m "feat(store): 共享类型与原子写入层"`。

### Task 4: 看板存储（讨论 / 任务 / 事件）

**Files:**
- Create: `src/main/store/boardStore.ts`, `src/main/store/eventLog.ts`
- Test: `tests/main/store/boardStore.test.ts`, `tests/main/store/eventLog.test.ts`

**Interfaces:**
- Consumes: Task 3 全部。
- Produces（`projectDir` = `<数据目录>/projects/<slug>`）：
  - `class EventLog { constructor(projectDir: string); append(e: Omit<FlagshipEvent,'seq'|'ts'>): Promise<FlagshipEvent>; list(afterSeq?: number): Promise<FlagshipEvent[]>; on('event', (e: FlagshipEvent) => void) }`（`events.jsonl`，seq 单调递增）
  - `class BoardStore { constructor(projectDir: string, events: EventLog) }`，方法：
    - `createDiscussion(input: { title: string; body: string; needsUser: boolean; createdBy: string; linkedDocs?: string[] }): Promise<Discussion>`（创建者自动加入 subscribers；文件 `discussions/D-<n>-<slug>.md`）
    - `replyDiscussion(id: string, author: string, body: string, status?: DiscussionStatus): Promise<Discussion>`（在正文末尾追加 `### <YYYY-MM-DD HH:mm> · <author>\n\n<body>`）
    - `subscribe(id: string, session: string): Promise<Discussion>`、`getDiscussion(id)`、`listDiscussions(status?)`
    - `createTask(input: { title: string; body: string; priority: Priority; createdBy: string }): Promise<Task>`（`tasks/TK-<n>-<slug>.md`）
    - `claimTask(id: string, session: string, branch: string): Promise<Task>`
    - `updateTask(id: string, actor: string, patch: { status?: TaskStatus; note?: string; conflicts?: string[] }): Promise<Task>`（note 追加到 `## 进展记录`；非法迁移抛 `InvalidTransitionError`）
    - `getTask(id)`、`listTasks(status?)`
    - `ALLOWED_TRANSITIONS`（导出）
  - 每个写操作在同一把项目锁（`<projectDir>/board.lock`）内完成"分配编号 + 写文件"，并 append 对应事件（`discussion_created` / `discussion_replied` / `discussion_status` / `task_created` / `task_updated`），事件 `ref` 为条目 id。
  - slug 规则：标题转小写，非字母数字（含中文）替换为 `-`，截 40 字符，空则用 `item`。

- [ ] **Step 1: 写失败测试**（临时目录）
  - `concurrent creates get unique ids`：`Promise.all` 10 个 `createTask` → id 集合为 `TK-1…TK-10`，`listTasks()` 长度 10。
  - `second claim is rejected`：`claimTask('TK-1','w1','task/TK-1-x')` 成功；`claimTask('TK-1','w2',…)` 抛 `InvalidTransitionError`，任务 assignee 仍为 `w1`。
  - `merged task cannot be cancelled`、`rejected can go back to review`（按状态机表各断言一次合法与非法）。
  - `reply appends record and keeps earlier records`：两次回复后 body 中两条 `### … · author` 按顺序存在；`status` 参数生效。
  - `createDiscussion adds creator to subscribers`。
  - `every write appends one event with ref`：创建任务后 `events.list()` 最后一条 `{kind:'task_created', ref:'TK-1'}`。
  - eventLog：`seq increases across instances`（新建第二个 EventLog 实例 append，seq 接续）。
- [ ] **Step 2:** 运行 → FAIL。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** PASS + lint。
- [ ] **Step 5: 提交** `git commit -m "feat(store): 讨论/任务看板与事件流"`。

### Task 5: 路径与项目配置存储

**Files:**
- Create: `src/main/paths.ts`, `src/main/store/projectStore.ts`
- Test: `tests/main/store/projectStore.test.ts`, `tests/main/paths.test.ts`

**Interfaces:**
- Produces:
  - `interface AppPaths { dataDir: string; isDev: boolean; mcpPort: number; sessionName(slug: string, role: string): string; projectDir(slug: string): string }`
  - `resolveAppPaths(opts: { appDataDir: string; isPackaged: boolean; settings?: { mcpPort?: number } }): AppPaths`（dev：`Flagship-dev`、端口 47822、名 `<slug>-dev-<role>`；prod：`Flagship`、47821、`<slug>-<role>`）
  - `class ProjectStore { constructor(paths: AppPaths); list(): Promise<ProjectConfig[]>; get(slug): Promise<ProjectConfig | undefined>; save(cfg: ProjectConfig): Promise<void> }`（`projects/<slug>/project.json`，原子写）
  - `defaultSessions(): SessionConfig[]` → triage/haiku/repo、architect/opus/worktree、worker-1/sonnet/worktree、reviewer/sonnet/integration，envProfile 全为 `claude-official`
  - `defaultWorktreeRoot(repoPath: string): string` → `<父目录>/<仓库名>-worktrees`
  - `validateSlug(slug: string): void`（`^[a-z][a-z0-9-]{1,30}$`，否则抛错）

- [ ] **Step 1: 写失败测试**：dev/prod 两组 `resolveAppPaths` 断言（`sessionName('flagship','triage')` 分别为 `flagship-dev-triage` / `flagship-triage`，端口 47822/47821，settings 覆盖端口生效）；`defaultWorktreeRoot('/Users/x/projects/flagship') === '/Users/x/projects/flagship-worktrees'`；`save` 后 `get` 往返；`validateSlug('Flag')` 抛错。
- [ ] **Step 2–4:** FAIL → 实现 → PASS + lint。
- [ ] **Step 5: 提交** `git commit -m "feat: 路径与项目配置存储"`。

### Task 6: Git 服务

**Files:**
- Create: `src/main/git/gitService.ts`
- Test: `tests/main/git/gitService.test.ts`

**Interfaces:**
- Produces:
  - `assertRepoAndBranch(repoPath: string, branch: string): Promise<void>`（非仓库 / 分支不存在 → 抛 `GitSetupError`，消息包含分支名）
  - `branchCheckedOutAt(repoPath: string, branch: string): Promise<string | undefined>`（解析 `git worktree list --porcelain`）
  - `ensureWorktree(repoPath: string, dir: string, opts: { branch: string; createFrom?: string }): Promise<'created' | 'reused'>`
    - 目录不存在：`git worktree add`（有 `createFrom` 时 `-b branch createFrom`，分支已存在则直接检出）
    - 目录是本仓库 worktree 且检出 `branch` → `'reused'`
    - 其他情况（非 worktree、别的仓库、别的分支）→ 抛 `GitSetupError`
  - `resolveSessionCwd(cfg: ProjectConfig, s: SessionConfig): Promise<{ dir: string; branch: string; createFrom?: string }>`：
    - `repo` → `{ dir: repoPath }`（不建 worktree）
    - `worktree` → `{ dir: <worktreeRoot>/<role>, branch: <slug>/<role>, createFrom: mainBranch }`
    - `integration` → 若 `branchCheckedOutAt(mainBranch)` 有结果用该目录，否则 `{ dir: <worktreeRoot>/integration, branch: mainBranch }`

- [ ] **Step 1: 写失败测试**（每个用例在临时目录 `git init -b main`，提交一次，建 `develop`）
  - `missing main branch throws`：`assertRepoAndBranch(repo,'nope')` 抛 `GitSetupError` 且消息含 `nope`。
  - `creates worktree with new branch from base`：`ensureWorktree(repo, wt, {branch:'flagship/architect', createFrom:'develop'})` → `'created'`，该目录 `git rev-parse --abbrev-ref HEAD` 为 `flagship/architect`。
  - `existing worktree on expected branch is reused`：再调一次 → `'reused'`。
  - `path occupied by non-worktree throws`：目录里放普通文件 → 抛错，且未创建分支。
  - `integration uses repo dir when main branch is checked out there`：mainBranch=`main` → dir 为 repoPath；mainBranch=`develop` → dir 为 `<worktreeRoot>/integration`。
- [ ] **Step 2–4:** FAIL → 实现（`child_process.execFile('git', …)`，不经 shell）→ PASS + lint。
- [ ] **Step 5: 提交** `git commit -m "feat(git): worktree 管理与主工作目录解析"`。

### Task 7: env profile 与 claude CLI 封装

**Files:**
- Create: `src/main/session/envProfile.ts`, `src/main/session/claudeCli.ts`, `src/main/session/trust.ts`
- Test: `tests/main/session/envProfile.test.ts`, `tests/main/session/claudeCli.test.ts`

**Interfaces:**
- Consumes: Task 2 结论（`HOSTING`、`TRUST`、`ALIVE`）。下文按 `HOSTING=bg` 写；若为 tmux，`buildStartCommand` 产出 tmux 命令，其余签名不变。
- Produces:
  - `BUILTIN_PROFILES: Record<string, EnvProfile>`，含 `claude-official`：`set: {}`，`clear` 至少包括 `ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_MODEL ANTHROPIC_SMALL_FAST_MODEL ANTHROPIC_DEFAULT_OPUS_MODEL ANTHROPIC_DEFAULT_SONNET_MODEL ANTHROPIC_DEFAULT_HAIKU_MODEL CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX`（实现时对照 Claude Code 文档补全，补全项写进代码注释的出处）
  - `cleanEnv(source: NodeJS.ProcessEnv): Record<string, string>` → 仅保留 `HOME USER PATH TERM LANG SHELL`（存在才带），`TERM` 缺省 `xterm-256color`
  - `buildSettings(profile: EnvProfile): { env: Record<string, string>; crossSessionInbound: 'accept' }`（clear 键值为 `""`，set 覆盖）
  - `interface StartSpec { name: string; model: string; cwd: string; mcpConfigPath: string; promptFile: string; profile: EnvProfile; initialPrompt: string; resumeSessionId?: string }`
  - `buildStartArgs(spec: StartSpec): string[]` → `['--bg','-n',name,'--model',model,'--permission-mode','bypassPermissions','--mcp-config',mcpConfigPath,'--append-system-prompt-file',promptFile,'--settings',JSON.stringify(buildSettings(profile)), …(resume ? ['--resume',id] : []), initialPrompt]`
  - `interface ClaudeCli { start(spec: StartSpec): Promise<{ bgId: string }>; stop(idOrName: string): Promise<void>; listAlive(): Promise<AgentListEntry[]> }`
  - `createClaudeCli(exec?: ExecFn): ClaudeCli`（`ExecFn = (cmd: string, args: string[], opts: { cwd?: string; env: Record<string,string> }) => Promise<{ stdout: string; stderr: string; code: number }>`；`start` 解析 `backgrounded · <id> · <name>`，解析失败抛错并带 stderr；`listAlive` 跑 `claude agents --json` 并按 `ALIVE` 规则过滤）
  - `ensureTrusted(dir: string): Promise<void>`（按 Task 2 的 `TRUST` 方案实现）

- [ ] **Step 1: 写失败测试**
  - `cleanEnv strips CLAUDE_ and ANTHROPIC_`：输入含 `ANTHROPIC_BASE_URL`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_PROFILE`、`HOME`、`PATH`、`FOO` → 输出键集合恰为 `{HOME, PATH, TERM}`。
  - `buildSettings clears and sets`：profile `{set:{ANTHROPIC_BASE_URL:'https://x'}, clear:['ANTHROPIC_BASE_URL','ANTHROPIC_MODEL']}` → `env.ANTHROPIC_BASE_URL === 'https://x'`、`env.ANTHROPIC_MODEL === ''`、`crossSessionInbound === 'accept'`。
  - `buildStartArgs includes bypass, settings and resume`：断言 `--permission-mode bypassPermissions` 相邻、`--settings` 后为合法 JSON、有 resume 时含 `--resume <id>`、最后一个参数为 initialPrompt。
  - `start parses bg id` / `start throws with stderr on unexpected output`（假 exec）。
  - `start passes cleaned env to exec`：在 `process.env` 注入 `ANTHROPIC_BASE_URL` 后调用，假 exec 收到的 env 无该键。
  - `listAlive filters by ALIVE rule`（假 exec 返回含存活/已结束两条）。
- [ ] **Step 2–4:** FAIL → 实现 → PASS + lint。
- [ ] **Step 5: 提交** `git commit -m "feat(session): env profile 与 claude CLI 封装"`。

### Task 8: SessionManager

**Files:**
- Create: `src/main/session/sessionManager.ts`
- Test: `tests/main/session/sessionManager.test.ts`

**Interfaces:**
- Consumes: `ClaudeCli`、`ensureTrusted`、`resolveSessionCwd`/`ensureWorktree`、`EventLog`、`AppPaths`、`BUILTIN_PROFILES`。
- Produces:
  - `class SessionManager extends EventEmitter`，构造 `(deps: { cli: ClaudeCli; events: EventLog; paths: AppPaths; project: ProjectConfig; writeMcpConfig: (sessionName: string) => Promise<string>; promptFileFor: (role: string) => string; initialPromptFor: (role: string) => string; pollMs?: number })`
  - `reconcile(): Promise<void>`：读 `<projectDir>/sessions.json`（`Record<name, {sessionId?: string; bgId?: string; cwd: string}>`）与 `cli.listAlive()`；存活的按名称关联（**不启动**），不存活的启动（有 sessionId 则 resume）。
  - `start(role: string): Promise<void>` / `stop(role: string): Promise<void>` / `restart(role: string)`
  - `list(): SessionRuntime[]`；事件 `'change'`（`SessionRuntime[]`）
  - `startPolling()` / `stopPolling()`：每 `pollMs`（默认 2000）`listAlive()`，`status` 映射 busy/idle，消失则 `offline`，状态变化 append `session_status` 事件（idle↔busy 切换不写事件，只 emit change，避免刷屏；offline/failed 写事件）。
  - `recordHello(sessionName: string, report: { model: string; env: Record<string, 'set' | 'empty' | 'unset'> }): { ok: boolean; mismatches: string[] }`：profile 的 clear 键必须为 `empty|unset`，set 键必须为 `set`；不一致 → `envOk=false`，append `session_env_mismatch`（text 列出键名，不含值）。
  - 启动前对 `worktree`/`integration` cwd 调 `ensureWorktree` + `ensureTrusted`；启动失败 → status `failed`、`error` 填 stderr、append `error` 事件。

- [ ] **Step 1: 写失败测试**（假 `ClaudeCli` 记录调用）
  - `reconcile does not start sessions that are alive`：listAlive 返回 `flagship-triage`，reconcile 后 `start` 只被调用 3 次（另外三个角色），且 triage 的 bgId 来自列表。
  - `reconcile resumes with saved sessionId`：sessions.json 有 architect 的 sessionId 且不存活 → start 的 spec.resumeSessionId 等于它。
  - `start failure marks failed and logs error event`。
  - `hello mismatch marks session envOk=false and logs event`：report 中 `ANTHROPIC_BASE_URL:'set'` → `ok=false`，mismatches 含该键，事件 text 不包含任何值。
  - `polling maps status and marks offline`（fake timers）。
- [ ] **Step 2–4:** FAIL → 实现 → PASS + lint。
- [ ] **Step 5: 提交** `git commit -m "feat(session): 会话生命周期、状态轮询与环境自检"`。

### Task 9: MCP 服务

**Files:**
- Create: `src/main/mcp/mcpServer.ts`, `src/main/mcp/tools.ts`
- Test: `tests/main/mcp/mcpServer.test.ts`

**Interfaces:**
- Consumes: `BoardStore`、`EventLog`、`SessionManager.recordHello`、`ProjectConfig`、`AppPaths`。
- Produces:
  - `startMcpServer(opts: { port: number; resolve: (project: string, session: string, token: string) => ToolContext | undefined }): Promise<{ close(): Promise<void> }>`；端点 `POST http://127.0.0.1:<port>/mcp/<project>/<session>`，请求头 `Authorization: Bearer <token>`；token 错误 → 401；端口被占用 → 抛错（由 main 进程在界面报错，不顺延）。
  - `interface ToolContext { project: ProjectConfig; session: string; board: BoardStore; events: EventLog; sessions: SessionManager }`
  - `writeMcpConfig(dir: string, opts: { port: number; project: string; session: string; token: string }): Promise<string>`：写 `{"mcpServers":{"flagship":{"type":"http","url":…,"headers":{"Authorization":"Bearer …"}}}}`，返回文件路径（存于 `<projectDir>/mcp/<session>.json`，权限 600）；token 随机 32 字节 hex，存入 sessions.json。
  - 工具（zod 入参；返回 markdown 文本；错误返回 `isError: true` 与原因）：
    `project_info`、`session_hello{model, env}`、
    `discussion_create{title, body, needsUser}`、`discussion_reply{id, body, status?}`、`discussion_get{id}`、`discussion_list{status?}`、`discussion_subscribe{id}`、
    `task_create{title, body, priority}`、`task_list{status?}`、`task_get{id}`、`task_claim{id}`（branch 由服务端生成 `task/<id>-<slug>`）、`task_update{id, status?, note?}`、
    `merge_request{taskId}`（→ review，append `merge_requested`）、`merge_result{taskId, merged, conflicts?, note?}`（→ merged/rejected，append `merge_result`）、
    `post_to_user{markdown}`（append `post_to_user`）、`route_note{target, summary}`（triage 记录转发，append `routed`）。
  - author/actor 一律取 ToolContext.session，不信任入参。

- [ ] **Step 1: 写失败测试**（真 HTTP 服务 + SDK `Client` + `StreamableHTTPClientTransport`，随机高位端口）
  - `rejects wrong token with 401`。
  - `task flow over MCP`：worker 会话 `task_create`→`task_claim` 返回含 `task/TK-1-` 的分支名→`merge_request`→reviewer 会话 `merge_result{merged:false, conflicts:['a.ts']}` → `board.getTask` 状态 `rejected`、conflicts `['a.ts']`；事件流中 actor 依次为对应会话名。
  - `discussion_reply records caller as author`：入参不带 author，记录中作者为调用会话名。
  - `invalid transition returns isError`：对 todo 任务直接 `merge_result` → `isError: true`。
  - `port in use throws`。
- [ ] **Step 2–4:** FAIL → 实现 → PASS + lint。
- [ ] **Step 5: 提交** `git commit -m "feat(mcp): 本地 MCP 服务与看板工具"`。

### Task 10: 角色提示词与项目创建编排

**Files:**
- Create: `resources/prompts/common.md`, `triage.md`, `architect.md`, `worker.md`, `reviewer.md`, `src/main/project/createProject.ts`, `src/main/project/triageBridge.ts`
- Test: `tests/main/project/createProject.test.ts`, `tests/main/project/prompts.test.ts`

**Interfaces:**
- Consumes: Task 4–9。
- Produces:
  - `renderPrompt(role: string, vars: { slug: string; sessionNames: Record<string, string>; mainBranch: string; goal: string }): string`：`common.md` + 角色文件（`worker-N` 用 `worker.md`），`{{slug}}` 等占位符替换；写到 `<projectDir>/prompts/<role>.md` 供 `--append-system-prompt-file` 使用。
  - `initialPromptFor(role)`：triage/worker/reviewer 为"调用 session_hello 后待命"；architect 为"调用 session_hello，然后根据项目目标起草/完善 docs/requirements/，并在 D-1 中列出待澄清问题（文档改动走任务分支 + merge_request）"。
  - `createProject(input: ProjectConfig, deps): Promise<void>`：`validateSlug` → `assertRepoAndBranch` → 对每个非 repo 会话 `resolveSessionCwd`+`ensureWorktree` → `ProjectStore.save` → 若无 D-1 则 `createDiscussion({title:'requirement', needsUser:false, createdBy:'flagship-app', linkedDocs:['docs/requirements/'], body: goal})` 并订阅 architect → `SessionManager.reconcile()`。git 校验失败时不写任何项目文件。
  - `class TriageBridge { constructor(write: (sessionName: string, text: string) => void, triageName: string); userInput(text: string): void; discussionReplied(d: Discussion, replyBody: string): void }`：`userInput` 原样写入；`discussionReplied` 写 `[flagship-event] 用户回复了 <id>《<title>》，请用 SendMessage 转发给订阅者：<subscribers 逗号分隔>。回复内容：\n<body>`；写入序列使用 Task 2 的 `INPUT`。
- 提示词内容要点按设计文档第 7 节逐条写入（triage 只分诊、默认转 architect、用 `route_note` 与 `post_to_user`；worker 的分支/提交/不 push 规则与 `merge_request` 后 SendMessage reviewer；reviewer 在主工作目录 `git status --porcelain` 为空且在主工作分支才合并，`git merge --no-ff`，冲突 `git merge --abort` + `merge_result` + SendMessage worker；工作区不干净时 `post_to_user` 报告且不合并；公共部分：会话名单、需要用户确认的事建讨论话题、遵守仓库 CLAUDE.md）。

- [ ] **Step 1: 写失败测试**
  - `renderPrompt replaces all placeholders`：结果不含 `{{`，含 `flagship-reviewer` 与 `develop`。
  - `worker-2 uses worker template`。
  - `createProject aborts before writing when branch missing`：mainBranch 不存在 → 抛错，`ProjectStore.list()` 为空，未调用 reconcile。
  - `createProject creates D-1 once`：调用两次只存在一个 D-1，subscribers 含 architect 会话名。
  - `triage bridge formats discussion event`：断言写入文本以 `[flagship-event] 用户回复了 D-1` 开头并含订阅者名。
- [ ] **Step 2–4:** FAIL → 实现 → PASS + lint。
- [ ] **Step 5: 提交** `git commit -m "feat(project): 角色提示词与项目创建编排"`。

### Task 11: PTY 挂载、IPC 与 main 组装

**Files:**
- Create: `src/main/session/ptyHub.ts`, `src/main/ipc.ts`, `src/shared/ipc.ts`
- Modify: `src/main/index.ts`, `src/preload/index.ts`
- Test: `tests/main/session/ptyHub.test.ts`

**Interfaces:**
- Produces:
  - `class PtyHub { constructor(spawn: SpawnFn); ensure(name: string, bgId: string): void; write(name: string, data: string): void; resize(name: string, cols: number, rows: number): void; snapshot(name: string): string; on('data', (name: string, chunk: string) => void); dispose(): void }`：每会话一个常驻 `claude attach <bgId>`（最小环境），保留最近 200KB 输出供新视图回放；attach 进程退出后 3s 重连（会话仍存活时）。`SpawnFn` 包装 node-pty 便于测试。
  - `src/shared/ipc.ts` 中 `FlagshipApi`（preload 暴露为 `window.flagship`）：
    `listProjects(): Promise<ProjectConfig[]>`、`createProject(cfg: ProjectConfig): Promise<void>`、`openProject(slug): Promise<void>`、
    `getSessions(): Promise<SessionRuntime[]>`、`sessionAction(role, 'start'|'stop'|'restart')`、
    `ptySnapshot(name): Promise<string>`、`ptyWrite(name, data)`、`ptyResize(name, cols, rows)`、
    `listEvents(afterSeq?)`、`listDiscussions()`、`listTasks()`、`replyDiscussion(id, body, status?)`、`setDiscussionStatus(id, status)`、`sendUserInput(text)`、`pickDirectory(): Promise<string | undefined>`、`defaultSessions(): Promise<SessionConfig[]>`、`defaultWorktreeRoot(repo: string): Promise<string>`、
    订阅：`onSessions(cb)`、`onEvent(cb)`、`onPtyData(cb: (name, chunk) => void)`、`onBoardChanged(cb)`；均返回取消订阅函数。
  - `main/index.ts`：单实例锁（`app.requestSingleInstanceLock()`，dev/prod 数据目录不同故互不影响——`app.setPath('userData', paths.dataDir)` 在锁之前）；启动 MCP（端口占用 → 弹窗报错并退出）；打开上次项目时 `reconcile()` + `startPolling()` + `ptyHub.ensure` 每个存活会话；`sendUserInput` 写 `user_input` 事件后经 `TriageBridge.userInput`；`replyDiscussion` 以 `user` 为作者写入后调 `TriageBridge.discussionReplied`。
- [ ] **Step 1: 写失败测试**（假 SpawnFn）：`snapshot keeps tail within 200KB`、`write forwards to the attached pty`、`reattaches after exit while session alive`（fake timers）。
- [ ] **Step 2–4:** FAIL → 实现 → PASS + lint + typecheck。
- [ ] **Step 5: 验证**：`volta run yarn dev`，在 DevTools 控制台调用 `window.flagship.listProjects()` 返回 `[]`。
- [ ] **Step 6: 提交** `git commit -m "feat: PTY 挂载、IPC 与主进程组装"`。

### Task 12: 界面——布局、会话列表、终端视图、主入口

**Files:**
- Create: `src/renderer/store.ts`, `src/renderer/components/Sidebar.tsx`, `TerminalView.tsx`, `MainEntry.tsx`, `Markdown.tsx`
- Modify: `src/renderer/App.tsx`
- Test: `tests/renderer/store.test.ts`

**Interfaces:**
- Consumes: `window.flagship`（Task 11）。
- Produces: 三栏布局（左 220px / 中自适应 / 右 320px），`selected: 'main' | <sessionName>`。
  - Sidebar：项目下拉 + "★ 主入口"（徽标 = `needs-user` 讨论数）+ 会话行（状态点：busy 橙 / idle 绿 / offline 灰 / failed 红；`envOk===false` 显示红色"环境异常"；模型名）+ 行内 启动/停止/重启 + 底部"＋ 新项目"。
  - TerminalView：xterm.js + fit addon；挂载时 `ptySnapshot` 回放，再订阅 `onPtyData`；键入 `ptyWrite`；尺寸变化 `ptyResize`。
  - MainEntry：事件时间线（按 kind 着色：user_input 绿、routed 黄、post_to_user 正文用 Markdown 渲染、其余蓝色一行摘要；带 ref 的可点击 → 打开详情抽屉，Task 13 实现抽屉，这里调用 `openDetail(ref)`）+ 底部多行输入框（Enter 发送，Shift+Enter 换行）→ `sendUserInput`。
  - Markdown：react-markdown + remark-gfm，链接用 `shell.openExternal`（经 preload）。
  - `store.ts`：`applyEvents(state, events)` 去重按 seq 追加（纯函数）。
- [ ] **Step 1: 写失败测试** `applyEvents dedupes by seq and keeps order`。
- [ ] **Step 2–4:** FAIL → 实现 → PASS + lint。
- [ ] **Step 5: 验证**：dev 模式下用一个临时测试项目（可在 Task 14 完成前通过 DevTools 调 `createProject`）确认会话列表状态点随 `claude agents` 变化、终端可交互、主入口输入出现在 triage 终端中。
- [ ] **Step 6: 提交** `git commit -m "feat(ui): 布局、会话列表、终端与主入口"`。

### Task 13: 界面——右栏三段与详情抽屉

**Files:**
- Create: `src/renderer/attention.ts`, `src/renderer/components/RightPanel.tsx`, `DetailDrawer.tsx`
- Test: `tests/renderer/attention.test.ts`

**Interfaces:**
- Produces:
  - `sortDiscussions(ds: Discussion[]): Discussion[]`：`needs-user` 置顶，其次 `discussing`，`settled` 在后；同组按 `updatedAt` 倒序。
  - `sortTasks(ts: Task[]): Task[]`：关注组（`rejected`、`review`）置顶，其次 `in_progress`、`claimed`、`todo`（按 P0→P2 再按创建时间），`merged`/`cancelled` 最后。
  - `isAttention(item): boolean`（讨论 `needs-user`；任务 `rejected`/`review`）。
  - RightPanel：讨论 / 任务 / Workers 三段可折叠堆叠，段头显示总数与关注数；折叠状态存 localStorage（try/catch）。Workers 段列出 role 非 triage/reviewer 的会话。
  - DetailDrawer：右侧滑出（覆盖右栏，宽 480px）；讨论：Markdown 正文 + 状态下拉 + 回复框（`replyDiscussion`）；任务：Markdown 正文 + 状态/分支/负责人/冲突列表；Worker：模型、cwd、当前任务（assignee 为它且状态非终态的任务）、"打开会话"按钮（切换中栏）。
- [ ] **Step 1: 写失败测试**：`sortDiscussions puts needs-user first`、`sortTasks puts rejected and review first and done last`、`isAttention`。
- [ ] **Step 2–4:** FAIL → 实现 → PASS + lint。
- [ ] **Step 5: 验证**：dev 模式下通过一个会话调用 MCP 创建讨论/任务，右栏实时出现、排序正确、抽屉渲染 markdown 表格与代码块、回复后 triage 终端出现 `[flagship-event]`。
- [ ] **Step 6: 提交** `git commit -m "feat(ui): 右栏看板与详情抽屉"`。

### Task 14: 界面——新项目表单

**Files:**
- Create: `src/renderer/components/NewProjectForm.tsx`
- Test: `tests/renderer/newProject.test.ts`

**Interfaces:**
- Produces: `buildProjectConfig(form: NewProjectFormValues): ProjectConfig`（纯函数，导出供测试）；`NewProjectFormValues = { name; slug; repoPath; mainBranch; goal; worktreeRoot; models: Record<string, string> }`。
- 表单字段：名称、slug（随名称自动生成可改）、仓库路径（`pickDirectory`）、主工作分支、项目目标（多行 markdown，带预览切换）、worktree 根目录（随仓库路径给默认值）、四个会话的模型（下拉：haiku/sonnet/opus，默认见 `defaultSessions()`）。提交中显示进度；失败显示后端错误原文（如"分支 develop 不存在"）。成功后进入项目主界面。
- [ ] **Step 1: 写失败测试** `buildProjectConfig maps models onto default sessions`（改 worker-1 为 opus 后对应 SessionConfig.model 为 opus，其余保持默认，envProfile 均为 `claude-official`）。
- [ ] **Step 2–4:** FAIL → 实现 → PASS + lint。
- [ ] **Step 5: 提交** `git commit -m "feat(ui): 新项目表单"`。

### Task 15: 打包、本地安装脚本与 dev 隔离验证

**Files:**
- Create: `electron-builder.yml`, `scripts/install-local.sh`
- Modify: `package.json`（`dist` 脚本、`build.extraResources` 带上 `resources/prompts`）

**Interfaces:**
- Produces: `scripts/install-local.sh [<git-ref>=main]`：`git worktree add --detach "$TMP/flagship-build-<ts>" <ref>`（不碰任何 agent 工作目录）→ `volta run yarn install --frozen-lockfile` → `volta run yarn dist` → 退出正在运行的 Flagship（`osascript -e 'quit app "Flagship"'`）→ 拷贝 `.app` 到 `/Applications`（覆盖）→ `git worktree remove` 临时目录。appId `com.flagship.app`，productName `Flagship`，仅 macOS arm64 dmg/dir 目标，不签名。
- [ ] **Step 1:** 配置并运行 `volta run yarn dist`，确认产出 `.app`，node-pty 原生模块在打包产物中可加载（启动后打开一个会话终端有输出）。
- [ ] **Step 2:** 运行 `bash scripts/install-local.sh`，确认 `/Applications/Flagship.app` 启动、数据目录为 `Flagship`、MCP 端口 47821。
- [ ] **Step 3: dev 隔离**：正式版运行时同时 `volta run yarn dev`，确认两者都能启动（数据目录、端口、会话名前缀互不冲突），dev 版项目列表与正式版独立。
- [ ] **Step 4: 提交** `git commit -m "build: macOS 打包与本地安装脚本"`。

### Task 16: 端到端验收（创建 flagship 项目并跑闭环）

**Files:**
- Create: `docs/superpowers/notes/2026-11-13-mvp0-acceptance.md`（逐条记录结果与截图路径）

按设计文档第 1 节成功标准，用**正式安装版**逐条验证：

- [ ] **Step 1:** 在 `~/projects/flagship` 从 `main` 创建 `develop`（`git branch develop main`），主目录保持在 `main`。
- [ ] **Step 2:** 在 app 中创建项目：名称 Flagship、slug `flagship`、仓库 `~/projects/flagship`、主工作分支 `develop`、目标取自 `docs/requirements/overview.md` 的产品定位段。确认 `flagship-worktrees/{architect,worker-1,integration}` 已建、四个会话启动、全部 `envOk`。
- [ ] **Step 3:** 主入口输入一个小需求（如"在 README 中写明如何安装和启动 flagship"），确认 triage `route_note` → architect 回复经 `post_to_user` 出现在主入口；architect 在 D-1 留言并创建任务。
- [ ] **Step 4:** 确认 worker-1 认领任务、在 `task/TK-…` 分支提交、`merge_request`；reviewer 在 integration 目录合并，`develop` 出现合并提交，任务 `merged`。
- [ ] **Step 5: 冲突路径**：手动在 `develop` 上制造与某进行中任务分支冲突的提交，确认 reviewer abort、任务 `rejected` 且列出冲突文件、worker 收到消息并重新提交后合并成功。
- [ ] **Step 6:** 在讨论抽屉回复 D-1，确认 architect 经 triage 收到。
- [ ] **Step 7:** 退出并重新打开 app，确认四个会话未重启（bgId 不变）、终端重新挂载。
- [ ] **Step 8:** 在污染环境中启动 app（`ANTHROPIC_BASE_URL=http://127.0.0.1:9 open -a Flagship` 或从带该变量的终端启动），新建/重启一个会话，确认它仍正常工作且自检通过。
- [ ] **Step 9:** 清理调试代码，`volta run yarn lint` 0 error，`volta run yarn test` 全绿；提交验收记录 `git commit -m "docs: MVP0 验收记录"`。
