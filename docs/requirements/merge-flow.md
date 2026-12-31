# 合并流程的 app 通知（D-81 q5，TK-422）

> 项目打开「app 自动合并」后，本文里由 reviewer 做的事改由 app 执行：试合并、检查、审查和提交都在合并目录（`<worktreeRoot>/merge`）里进行，合并临时分支、快进、暂缓和合并结果通知不变，但不再有发给 reviewer 的通知。流程与差异见 [lead-slot.md §5](lead-slot.md)。有子仓库的项目一律如此，几个仓库怎么一起合入见 [multi-repo.md §3](multi-repo.md)。

## 背景
以前 `merge_request` 之后要 worker 自己 SendMessage reviewer，`merge_result` 之后要 reviewer 自己 SendMessage 负责人：app 只唤醒 reviewer、不投递消息，巡检多次报「reviewer 可能没收到合并请求」。reviewer 遇到发布锁 / 文档锁 / 主工作目录不干净会暂缓合并，锁释放后没人唤醒它，项目因此停过很久。现在三件事都由 app 做。

## 规则

### 合并请求
`merge_request` 成功（任务进入 `review`）后，app 向 reviewer 注入：

```
[flagship-event] 合并请求 TK-n《标题》，分支 <分支>，负责人 W-n（显示名）
```

reviewer 休眠则先唤醒。注入 key 为 `merge-request:TK-n`，同一任务在队列里排队期间不重复入队；被打回后重新 `merge_request` 是新的请求，再次注入。

### 合并结果
`merge_result` 之后，app 向任务**负责人**注入（休眠则先唤醒）：

- 已合并：`TK-n《标题》已合并（提交 <短 sha>）`，附 reviewer 的非阻塞意见（如有）；
- 被打回：`TK-n《标题》合并被打回（原因 conflict / checks_failed / other；冲突文件；说明；checkOutput 末尾 600 字符）`，完整内容在 `task_get`。原因是 `checks_failed` 时，末尾附上次完整检查通过之后合入的直改（D-122），提示负责人先看是不是它们引起的；只跑了某个分档的合并不算完整检查。

负责人取任务的 `assignee`（合并后仍保留），缺失时用 `lastAssignee`。Architect 自己执行的任务（`selfAssign`，TK-418）负责人就是 Architect，结果自然发给 Architect。key 带触发事件序号，每次结果各发一条。

### reviewer 在合并目录里合并，app 快进主工作分支（TK-514）

以前 reviewer 直接在主工作目录（检出主工作分支的目录）里 `merge --no-commit` → 跑检查 → 提交，检查期间主工作目录处于半合并状态，app 的文档入库、发布脚本同步 develop 都要等它，锁和未提交改动又会反过来挡住合并。现在：

```mermaid
sequenceDiagram
  participant R as reviewer（合并目录）
  participant A as app
  participant I as 主工作目录（检出主工作分支）
  R->>R: git switch -c review/TK-n-<时间戳> <主工作分支>
  R->>R: merge --no-ff --no-commit 任务分支 → 检查 → commit --no-edit
  R->>A: merge_result(merged=true, commit=<合并临时分支 HEAD>)
  A->>A: 持 flagship-artifact.lock；无 flagship-release.lock
  alt 主工作分支是 commit 的祖先
    A->>I: git merge --ff-only <commit>
    A->>R: 删除合并临时分支，合并目录回到 detached
    A-->>R: 已合并（记录 mergeCommit，通知负责人）
  else 主工作分支已前进
    A-->>R: 拒绝：主工作分支已前进，请在合并临时分支上合入最新主工作分支后重新验证
  else 锁存在 / 主工作目录未提交改动挡住 ff-only
    A-->>R: 快进暂缓（原因解除后 app 自动快进并记录）
  end
```

- **合并目录**：没打开「app 自动合并」时就是 reviewer 会话自己的目录，会话配置 `cwd: 'worktree'`，与 worker 同级（`<worktreeRoot>/reviewer`），由 app 在 reviewer 启动时创建（首次创建停在停靠分支 `<slug>/reviewer`，第一次合并后起空闲时保持 detached）；`yarn install` 等初始化与 worker 相同。它**从不检出主工作分支**，所以发布脚本「develop 在某个 worktree 检出」的判断仍只命中主工作目录。
- **迁移**：打开 reviewer 仍为 `cwd: 'integration'` 的旧项目时，app 把配置改为 `worktree` 并写回 `project.json`；reviewer 下次以**新会话**在新目录启动（已在旧目录运行的会话对账时不报「工作目录不一致」，标记需重启，空闲 / 任务边界自动重启）。
- **旧项目迁移后一律新会话（TK-46，本机看板）**：reviewer 与 triage / Monitor 一样，**任何启动都是新会话**（不带 `--resume`）——它不认领任务，工作靠看板 `task_list(status="review")` 就够；迁移、提示词升级后带着旧对话历史被「恢复」，会按旧流程（在主工作目录合并、不在主工作分支就暂缓）办事，某个旧项目迁移后曾因此空转。新流程下 reviewer 误调 `merge_defer` 时 app 不记录暂缓、直接在工具结果里返回新流程的合并引导（`git switch -c review/<任务号>-<时间戳> <主工作分支>` 后合并即可），不会出现「解除 → 再暂缓」的反复注入。
- **合并临时分支** `review/TK-n-<yyyymmddHHMMSS>`：从主工作分支最新提交切出；提交信息保持 git 默认的 `Merge branch '<任务分支>' into review/…`。**只在本地，永不推送。**
- **合入后推送**：项目打开「合入后推送工作分支」（默认关闭）后，由 app 在后台把工作分支推到远端，reviewer 和 worker 都不用推，见 [multi-repo.md §3.8](multi-repo.md)。
- **快进由 app 做**（`merge_result` 带 `commit`）：app 先取 `flagship-artifact.lock`（与文档入库互斥），再确认没有 `flagship-release.lock`，然后检查主工作分支是否是该提交的祖先：是 → 在主工作目录 `git merge --ff-only <commit>`（主工作分支检出在那里，不能用 `update-ref`；没有任何目录检出时才用带旧值保护的 `update-ref`），记录 `mergeCommit`，删除已合入的合并临时分支并把检出它的合并目录切回 detached；否 → 拒绝并列出主工作分支新增改动的文件，reviewer 在同一合并临时分支 `git merge <主工作分支>` 后按新增改动**分档**重新验证（只多了文档就只跑文档档）。
- **不合并的结果**（冲突、检查失败、违背用户决定、钩子拦下）：reviewer `merge --abort`，`git switch --detach` + `git branch -D` 丢弃合并临时分支，`merge_result(merged=false, …)`。主工作目录全程不受影响。
- 不带 `commit` 的 `merge_result merged=true`（旧流程、分支无新提交）照旧：读取主工作分支当前提交作为 `mergeCommit`。
- **兜底清理**：项目激活时（app 启动 / 打开项目）删除遗留的合并临时分支：已合入主工作分支的，和未合入但对应任务已不在 `review` 的；检出它的目录不干净时跳过。

### 暂缓与自动唤醒

锁与主工作目录只影响**最后的快进**，reviewer 的合并和检查不再被它们挡住：

| 原因 | 含义 | 解除条件 |
|---|---|---|
| `release_lock` | git common dir 下有 `flagship-release.lock`（发布同步中） | 锁文件消失 |
| `artifact_lock` | 有 `flagship-artifact.lock`（app 正在写文档） | 锁文件消失 |
| `dirty` | 主工作目录有进行中的合并，或未提交改动挡住了 `--ff-only` | 重试快进成功 |

- **快进暂缓**（TK-514）：`merge_result` 带 `commit` 时快进被挡住，app 在任务进展里写「验证通过，主工作分支快进暂缓：…」，任务保持 `review`，`MergeDeferTracker` 记下待快进的提交（含 reviewer 的意见），每 15 秒重试；成功后自动记录合并结果并通知负责人，reviewer 不用再调用。重试时主工作分支已前进（例如先暂缓的另一个任务先快进了），向 reviewer 注入「TK-n 暂缓的快进没有完成：主工作分支已前进…」，由它重新验证。
- **merge_defer**（TK-422，旧流程）：reviewer 直接在主工作目录合并时调用 `merge_defer(taskId, reason, detail?)`（仅 reviewer，任务必须处于 `review`），任务保持 `review`，进展里追加「合并暂缓：…」；条件解除后 app 向 reviewer 注入 `[flagship-event] 合并暂缓的原因已解除，可以继续合并：TK-a、TK-b …`（同一轮解除的合成一条，休眠则先唤醒）。新流程不需要它；已在等快进的任务再被 `merge_defer` 不会覆盖待快进的提交。
- 本机计算资源被独占（TK-492）时 app 直接把合并请求记为暂缓（`resource`），资源回到共享后通知 reviewer。
- 暂缓记录只在内存里：app 重启后 reviewer 被唤醒时会从 `task_list` 重新处理 `review` 任务（停在合并临时分支上、进展里有「快进暂缓」的，重新 `merge_result` 带同一个 commit 即可）；任务已离开 `review` 的记录自动丢弃。
- 主工作目录不干净（`dirty`）连续超过 **30 分钟**，app 通知 Architect（只通知一次，目录恢复后重新计时）。巡检的「主工作目录不干净」告警看真正的主工作目录（检出主工作分支的目录），合并目录的合并状态照旧显示在左栏。

### 合并前验证

打开后，任务请求合并先由验证 agent 选测试、app 在 `<worktreeRoot>/verify` 里运行，通过才进合并队列，见 [merge-checks.md §7](merge-checks.md)。

### 全量测试

合并时只跑合并检查。耗时的完整测试由 app 每晚、阶段完成前或手动在单独的目录里跑，不占用合并目录，也不影响合并，见 [merge-checks.md §6](merge-checks.md)。

## 锁和排队

谁会挡住谁。下面没有写「互斥」的两件事可以同时进行。

| 锁 / 排队 | 在哪 | 管什么 | 和谁互斥 |
|---|---|---|---|
| 合并队列 | app 内（`review/appMerger.ts`） | 合并任务、同步主线，一次一个 | 队列内部互斥；常驻 reviewer 会话还在时整个队列等待 |
| 合并前验证队列 | app 内（`verify/verifier.ts`） | 一次验证一个任务 | 队列内部互斥；常驻 reviewer 会话还在时等待。任务验证完才进合并队列 |
| 全量测试 | app 内（`fullTest/fullTestService.ts`） | 一次跑一个 | 失败归因、验证 memory 改进和它共用全量测试目录，有全量测试要跑时它们让开 |
| 直改 | app 内（`review/quickChangeService.ts`） | 状态修改逐个执行；每个直改最多一个检查在跑 | 不同直改的检查可以同时跑 |
| 本机资源独占 | `resources/resourceService.ts` | 用户或 worker 独占本机计算资源 | 挡住合并、合并前验证、全量测试、归因、直改检查的开始 |
| 发布锁 `flagship-release.lock` | git common dir | `release.sh` 同步主工作分支 | 挡住主工作分支快进和文档入库 |
| 文档入库锁 `flagship-artifact.lock` | git common dir | app 写主工作目录、快进主工作分支 | 快进与文档入库互斥；`release.sh` 同步前等它 |
| 全量失败标记 `flagship-release-blocked` | git common dir | 全量测试的稳定失败还没修好 | 挡住发布（不挡合并） |
| 发布器 | app 内（`update/release.ts`） | 一键发布与自动发布 | 同一时间只发布一次；发布和构建安装中挡住 app 自动重启 |
| 目录独占 `DirGate` | app 内（`git/dirGate.ts`） | 按目录：新建 / 初始化 worktree 与往里面补建子仓库 | 只挡同一个目录 |
| worktree 初始化 | app 内（`git/worktreeSetup.ts`） | 同一项目同一角色（或目录名）不能同时跑两份 | 主工作目录的初始化并发请求合并成一次 |

## 代码
- `src/main/project/mergeNotice.ts`：文案、`notifyMergeEvent`、`MergeDeferTracker`（含快进暂缓与重试）；
- `src/main/git/reviewLanding.ts`：快进（`landReviewedCommit`；带子仓库时先确认全部能前进，再先子仓库、后主仓库）、合并临时分支命名与遗留清理（`cleanupReviewBranches`）；
- `src/main/project/mergeRecord.ts`：记录「已合并」（`merge_result` 与暂缓快进完成后共用）；
- `src/main/controller/projectLifecycle.ts`：事件监听里调用 `notifyMergeEvent`，激活 / 停用时启停 tracker，激活时清理遗留合并临时分支；打开项目时迁移 reviewer 的工作目录；
- `src/main/review/appMerger.ts`：app 自动合并（TK-557），复用上面的快进、暂缓与记录；
- `src/main/review/parentTasks.ts`：父任务与子任务的派单前同步和用户确认（[subtasks.md](subtasks.md)）；
- `src/main/mcp/tools.ts`：`merge_result`（`commit` 参数）、`merge_defer` 工具；
- `resources/prompts/reviewer.md` 与 `resources/prompts/guides/review-landing.md`：reviewer 的合并步骤。
