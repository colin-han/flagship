# 项目归档：释放磁盘空间（D-69）

## 1. 目标

归档项目时尽量释放磁盘空间，同时**不丢失无法恢复的数据**；以后恢复（unarchive）时，项目回到归档那一刻的状态（含各 worktree 的未提交改动，见 §2 q1）。

有 architect 的项目在归档前先由 architect 与用户沟通「要打包的内容」和「要删除清理的内容」，讨论定论后才弹确认框（§11，用户 12-18，#22339）。

TK-209 的旧归档只关闭项目、隐藏项目，不释放空间。**新归档完全取代旧归档**（D-69 q5），界面上的「归档 / 取消归档」入口和 `flagship_project_archive`（R2）工具都改走本流程。

空间主要占在各会话的 worktree 上（每个 worktree 各有一份 `node_modules` 和构建产物，flagship 本身约 6 GB）；项目数据目录 `<数据目录>/projects/<slug>/` 一般只有十几 MB。

## 2. D-69 的决定

| # | 问题 | 决定 |
|---|---|---|
| q1 | worktree 里有未提交的改动 | **打包保存，恢复时放回**（用户 12-17，#22247，取代 D-69 原决定「直接丢弃」）。预检时列出哪些 worktree 有未提交改动（文件数），确认弹窗写「这些未提交的改动会打包保存，恢复时放回」。已跟踪文件的改动存成 `git diff --binary HEAD` 的 patch；未跟踪且未被 .gitignore 忽略的文件按原相对路径原样打包；被忽略的文件（`node_modules`、构建产物等）不保存 |
| q2 | Claude Code 会话记录（`~/.claude/projects/`） | **不动**，留在原处。恢复时 worktree 重建在**原路径**，`--resume` 和成本统计继续可用 |
| q3 | 已合并的任务分支 | **保留**，不删任何分支 |
| q4 | 压缩包存放位置 | `<数据目录>/archives/`，设置页可以改（新增应用设置 `archiveDir`，空 = 默认） |
| q5 | 旧的「归档」 | 用新归档替换 |

## 3. 不会动的东西

- 主仓库目录（`repoPath`，即主工作目录）、主工作分支、所有分支与提交都不动；
- Claude Code 会话记录（q2）；
- 例外：多仓库项目里 app 挂进主工作目录的子仓库（[multi-repo.md §6](multi-repo.md)），即使主工作目录是仓库目录也会在归档 / 删除 worktree 时卸掉，恢复后打开项目重新补挂。有未提交改动、提交不在任何分支 / 标签上、里面还有别的仓库的保留不动；
- 删除 worktree 用 `git worktree remove --force`（或等价操作），只删工作目录与 `.git/worktrees/<名>` 元数据，**提交都留在仓库里**；
- **detached HEAD 保护**：worktree 处于 detached HEAD、且该提交不在任何分支上时，归档前先建 ref `refs/flagship-archive/<slug>/<会话名>` 指向它，避免提交变成悬空对象被 gc 掉；清单记录这个 ref，恢复时用它检出，恢复成功后删除该 ref。

## 4. 归档流程

```mermaid
flowchart TD
    A[用户点「归档」/ agent 调 flagship_project_archive 并获允许] --> B[预检 archivePreview]
    B --> C{确认弹窗：worktree 列表、有未提交改动的会打包保存、预计释放空间、压缩包位置}
    C -->|取消| Z[不做任何事]
    C -->|确认| D[停止项目：停全部会话 / Monitor 脚本 / scheduler 触发]
    D --> D2[有未提交改动的 worktree：patch + 未跟踪文件存进数据目录 worktrees/会话名/]
    D2 --> E[写清单 manifest.json：每个 worktree 的会话、路径、分支、HEAD、savedChanges]
    E --> F[打包项目数据目录 → archives/slug-时间戳.tar.gz]
    F --> G[校验：重新列出压缩包内容，与清单里的文件列表、条数一致]
    G -->|失败（含保存改动失败）| X[删除不完整的压缩包与 worktrees/，项目保持「已关闭、未归档」，报错]
    G -->|通过| H[逐个删除 worktree 目录]
    H --> I[删除已打包的数据文件，只保留 project.json 与 archive.json]
    I --> J[project.json 标记 archived，时间线 / 日志记录：释放空间、压缩包路径、失败项]
```

### 4.1 预检（只读）

返回给界面：

- 每个 worktree：会话名（W-n / 角色）、路径、分支或 detached HEAD、是否存在、未提交改动文件数（`git status --porcelain` 行数）、目录大小；
- 数据目录大小、预计释放总空间（worktree + 数据目录 − 预计压缩包大小，压缩包大小可按数据目录大小粗估）；
- 压缩包将要写到的路径、目标卷的剩余空间（不足时预检直接报错，不允许归档）。

计算目录大小可能较慢（`node_modules`），用异步 `du -sk` 或等价方法，界面显示「计算中」。

### 4.2 压缩包内容

- `worktrees/<会话名>/`（TK-521，只有存在未提交改动的 worktree 才有）：`changes.patch`（`git diff --binary HEAD`，含暂存与未暂存的已跟踪文件改动；没有则无此文件）与 `files/`（未跟踪、未被忽略的文件，按它们在 worktree 里的相对路径存放）；这个目录只在归档期间存在于数据目录里，打包后随其余数据一起被清理，恢复时也不当作项目数据放回；
- 整个 `<数据目录>/projects/<slug>/`（任务、讨论、事件日志及其 `.bak`、附件、memory、Monitor / scheduler 及历史、阶段、prompts、mcp 配置、sessions.json 等），只排除 Flagship 自己的锁（`*.lock`）和消息数据库的附属文件（打包前已并入 `timeline.db`，见 [统一主时间线](unified-timeline.md) §10）；`extra/`、`worktrees/`、`restored-changes/`、`attachments/`、`monitors/` 里是用户内容，一律原样打包，同名文件也不跳过（TK-675）。打包按文件清单进行，打包与校验用同一份规则；macOS 上 `._*` 按普通文件打包和解包（`archive.json` 记 `literal: true`，旧压缩包按原方式解包）；打包项里的符号链接只保存链接本身、不跟随（指向要删内容的见 §12）；套接字、管道打不进压缩包，预检时列出，用户确认「不要了」后跳过、其余照常打包（TK-676）；
- `manifest.json`：

```json
{
  "version": 2,
  "slug": "flagship",
  "archivedAt": "2026-12-01T10:00:00.000Z",
  "appVersion": "0.3.64",
  "repoPath": "/Users/…/flagship",
  "mainBranch": "develop",
  "worktrees": [
    { "session": "flagship-w-1", "label": "W-1（W-H-1）", "path": "/Users/…/flagship-worktrees/w-1",
      "branch": "task/TK-365-…", "head": "abc123…", "detachedRef": null, "dirtyFiles": 3,
      "savedChanges": { "patch": "worktrees/flagship-w-1/changes.patch", "filesDir": "worktrees/flagship-w-1/files", "files": ["notes/todo.md"] } }
  ],
  "files": 1234
}
```

`version` 为 2（TK-521 起）；1 是旧版（未提交改动直接丢弃，没有 `savedChanges`），**恢复时两个版本都接受**。`savedChanges` 缺省表示该 worktree 当时没有未提交改动（或旧版）。

格式用 `tar.gz`（系统 `tar`，macOS 自带 bsdtar）。先写到 `<archiveDir>/.<名>.partial`，校验通过后改名为正式名，避免留下看似完整的半成品。

### 4.3 归档后的项目数据目录

只保留：

- `project.json`（加 `archived: true`）；
- `archive.json`：压缩包绝对路径、归档时间、释放空间、worktree 数、清单摘要（界面展示用，不必解包）。

项目列表里的已归档项目（「显示已归档」开关沿用）显示归档时间、释放了多少空间，并提供「恢复」按钮。

### 4.4 失败处理

- 打包或校验失败（含保存未提交改动失败）：删除 partial 文件与 `worktrees/`，不删任何 worktree 或数据，项目保持已关闭、未归档，界面提示原因；
- 删除 worktree 时个别失败（如文件被占用）：继续删其余的，失败项记入 `archive.json` 的 `failed` 与时间线，项目仍标记为已归档（数据都已在压缩包里）；恢复时对已存在的 worktree 目录走复用逻辑（`ensureWorktree` 的 reused）；
- 整个过程串行执行（与删除项目共用 `windowState.serial`），同一项目不能同时归档 / 恢复。

## 5. 恢复流程（unarchive）

```mermaid
flowchart TD
    A[已归档项目点「恢复」] --> B[读 archive.json，检查压缩包存在；不存在则报错并提示路径]
    B --> C[解包到临时目录，校验 manifest.json]
    C --> D[把数据文件放回 projects/slug/，不覆盖 project.json]
    D --> E[按清单逐个重建 worktree：原路径、原分支；detached 的用 refs/flagship-archive 检出]
    E --> E2[有 savedChanges 的：git apply patch，再把未跟踪文件放回原位]
    E2 --> F[对新建的 worktree 跑项目的 worktreeSetup 钩子]
    F --> G[清除 archived 标记，删除 archive.json；压缩包改名为 *.restored.tar.gz 保留]
    G --> H[自动打开项目：启动团队继续执行（用户 12-18，#22328）]
```

- 分支已不存在（被人删掉）：从清单里的 HEAD 提交建同名分支；HEAD 提交也不存在时跳过该 worktree，记入结果，会话下次启动时按常规逻辑新建 worktree；
- 原路径已被别的东西占用（非该仓库的 worktree）：跳过并报告，不覆盖；
- **放回未提交改动**（TK-521）：在新建的 worktree 上先 `git apply` patch，再把未跟踪文件复制回原相对路径（已存在的文件不覆盖）。任何一步失败都**不让恢复整体失败**：patch 与文件原样保留在数据目录 `restored-changes/<会话名>/`，恢复结果与「项目已从归档恢复」事件里写明位置和原因；worktree 目录已存在（复用）或没能重建时同样保留，不覆盖现有文件；
- 恢复成功后压缩包**不删**，改名为 `*.restored.tar.gz`，由用户自己清理（界面在恢复完成提示里给出路径）；
- **恢复后自动打开项目**（TK-523，用户 12-18，#22328，取代 D-69 原设计「恢复后不自动打开」）：恢复成功才打开，等同于在已关闭分组点「打开」，项目启动团队继续执行；恢复失败显示原因，项目保持已归档、不打开；恢复成功但打开失败时结果里提示，项目已恢复、可手动打开。入口有两处：侧栏（在发起窗口里切换到该项目）与总览窗口（聚焦已有窗口或新开窗口）。

## 6. 接口

- IPC：`project:archivePreview(slug)` → 预检结果；`project:archive(slug)` → 归档结果（释放空间、压缩包路径、失败项）；`project:unarchive(slug)` → 恢复结果。长操作期间推送进度事件（阶段 + 当前项），界面显示进度；
- `flagship_project_archive(archived, reason)`（R2）：确认弹窗里展示预检摘要（worktree 数、会打包保存的未提交改动、预计释放空间），允许后执行同一流程；
- 应用设置 `archiveDir`（可选，绝对路径；空 = `<数据目录>/archives/`），设置页可选目录。

## 7. 任务拆分

1. 后端：预检、归档、恢复服务 + IPC + agent 工具改造 + 测试（1 级）；
2. 界面：确认弹窗（预检结果）、进度、已归档项目的恢复入口与结果提示、设置页 `archiveDir`、e2e（3 级，依赖 1）。

## 8. 实现（TK-371）

- 核心：`src/main/git/projectArchive.ts`（`previewArchive` / `archiveProjectData` / `restoreProjectData`，打包用系统 `tar`，目录大小用 `du -sk`，剩余空间用 `statfs`；三者可注入以测试）；共享类型与文案：`src/shared/projectArchive.ts`。
- 生命周期：`ProjectLifecycleService.archivePreview / archiveProject / unarchiveProject`，整个归档（含停止项目）与恢复在 `windowState.serial` 内执行；`setProjectArchived` 改走新流程；打开已归档项目时先自动恢复。旧式归档（没有 `archive.json`）恢复时只清标记。
- 归档前往事件日志写一条「项目归档」（随数据打包），恢复后再写一条「项目已从归档恢复」（重建 / 跳过的 worktree、压缩包新路径）；详细结果同时写 app 日志。
- 主仓库不可用（`git worktree list` 失败）时跳过 worktree，只归档数据。
- IPC：`archivePreview` / `archiveProject` / `unarchiveProject`，进度推送 `archiveProgress`（`{ slug, op, phase, item? }`）。
- 应用设置 `archiveDir`（绝对路径）；`resolveArchiveDir` 空 = `<数据目录>/archives/`。设置页 UI 由界面任务做。
- agent 工具 `flagship_project_archive`：确认弹窗「之后」一栏带预检摘要（`archivePreviewSummary`）；预检失败（如空间不足）时拒绝提交。

## 9. 总览窗口入口与未提交改动保存（TK-521）

- 总览窗口（独立窗口）的每个项目卡片、以及「已关闭」分组里的每一行都有「归档」按钮（已归档的项目不在总览里）；点击打开与侧栏入口相同的 `ArchiveDialog`（预检 → 确认 → 进度 → 结果），不打开 / 切换项目主窗口；运行中的项目由归档流程先停止全部会话（确认弹窗文案不变）。
- 未提交改动保存见 §2 q1、§4.2、§5；`ArchiveInfo` 新增 `saved`（保存了改动的 worktree 与文件数），`discarded` 只在旧归档里有值；进度阶段新增「保存未提交改动」（`saving-changes`）。

## 10. 总览窗口显示已归档项目并可一键恢复（TK-523）

- 总览快照 `OverviewSnapshot.archived`：已归档项目的轻量信息（`slug`、`name`、`archivedAt`、`archiveBytes`，取自 `archive.json` 与压缩包文件大小；旧式归档只有名称），按名称排序；已归档项目不进 `projects`，不算运行中 / 已关闭的统计。
- 总览窗口列表末尾新增折叠分组「已归档 N」（默认折叠，展开状态记住，样式同「已关闭」）：每行图标、名称、归档时间与压缩包大小、「恢复」按钮。
- 「恢复」打开 §5 的恢复确认弹窗（弹窗里写明「恢复后会打开项目」）；确认后走 IPC `restoreAndOpenProject(slug, openAs)`：`unarchiveProject` 成功后 `reopenProject`（总览）/ `switchProject`（侧栏）。弹窗打开与恢复进行期间，各行按钮禁用并显示忙碌；完成后该项目从「已归档」分组移到运行中的项目卡片。

## 11. 归档前沟通：打包 / 清理清单（用户 12-18，#22339）

归档时要和该项目的 architect 沟通，把项目运行过程中的数据（日志等）一起打包备份：

1. 在该项目的主入口建一个讨论，和用户确认「要打包的内容」和「要删除清理的内容」；
2. 讨论定论后，再弹出确认框；
3. 用户确认后才开始归档。

```mermaid
flowchart TD
  A[用户点「归档」：侧栏 / 总览 / 项目设置，或 agent 调 flagship_project_archive] --> B{项目有 architect?}
  B -->|没有| Z[退回原流程：预检后直接弹确认框（§4）]
  B -->|有| C[app 建归档请求 AR-n；项目已关闭时先在后台启动]
  C --> D[app 在该项目建讨论「归档准备：项目名」，主题 = 预检结果 + 默认清单；订阅并通知 architect]
  D --> E[architect 调查运行日志、测试产物、缓存、会话记录等，给出建议清单并提问 needs-user]
  E --> F[用户在讨论里确认 / 调整]
  F --> G[architect 用 archive_plan_set 提交最终清单，然后定论 settled]
  G --> H[app 在发起归档的窗口弹确认框：打包项、清理项、各项大小、预计压缩包与释放空间]
  H -->|确认| I[停止项目并按清单归档]
  H -->|稍后再说| J[请求保留；总览 / 侧栏显示「继续归档」，可以再次弹出]
  H -->|放弃归档| K[请求取消，讨论 closed]
```

### 11.1 归档请求

- 状态：沟通中（`discussing`）→ 待确认（`confirming`）→ 归档中（`archiving`）→ 已归档（`done`）；任何时候（归档中除外）都可以取消（`cancelled`），取消时讨论用 `closed` 关闭并写明原因；讨论被别人关闭时请求也随之取消。归档失败、或在「有 agent 正在工作」的确认框里取消时回到待确认，可以重试。
- 同一项目同时只能有一个进行中的请求；再点「归档」打开的是同一个请求（沟通中视图或确认框）。
- 持久化在 `<数据目录>/archive-requests.json`（不在项目数据目录里：归档后项目数据目录会被清空）。app 重启后照常继续；上次退出时还在「归档中」的请求，项目已标记归档就算完成，否则回到待确认并写明原因。
- 总览卡片 / 「已关闭」分组的「归档」按钮在有请求时显示状态徽标（「归档沟通中 / 归档待确认」）并变成「继续归档」；侧栏在当前项目有请求时显示一条提示和「继续归档」，项目菜单里的「归档项目」变成「继续归档…」。

### 11.2 讨论

由 app 在**该项目**的看板上建（`needs-user`、置顶），订阅该项目的 architect，并给它注入 `[flagship-event] 归档请求 AR-n`。主题包括预检结果（预计释放、压缩包位置）、默认打包清单（数据目录、各 worktree 的未提交改动）、默认清理清单（全部 worktree）和可以调整的范围。architect 的步骤见 `guide(archive)`。

### 11.3 `archive_plan_set(requestId, include[], cleanup[])`（仅 architect）

每项 `{ path, reason }`（绝对路径；相对路径按主仓库解析，`~/` 按 home）。app 按白名单校验（`src/main/git/archivePlan.ts`，按真实路径判断，符号链接不能带出白名单），任一项不合格整份拒绝并列出原因：

| | 允许 | 不允许 |
|---|---|---|
| 打包（include） | 项目仓库与各 worktree 内的任意路径（含被忽略的日志、`test-results/` 等）；本项目各会话的 Claude Code 会话记录目录（`~/.claude/projects/<编码>`） | `.git`、仓库外的其他路径、不存在的路径 |
| 清理（cleanup） | 仓库 / worktree 内**被 .gitignore 忽略**且不含已跟踪文件的路径；本项目的会话记录（**必须同时在打包清单里**） | 已跟踪文件、`.git`、主仓库目录本身、worktree 根目录（默认就删）、仓库外路径 |

可以重复提交（以最后一次为准）。讨论定论时有清单 → 进入待确认并弹框；讨论定论了却没提交清单 → 不弹框，提醒 architect 补交；先定论后提交 → 提交时立即弹框。

### 11.4 确认框

讨论定论（且已有清单）后，在发起归档的窗口弹出；那个窗口已经关了（或由 agent 发起）就打开总览窗口在那里弹，并发系统通知（点击再次弹出）。内容：打包清单（默认项 + 额外项）、清理清单（额外项 + worktree），各项大小；预计压缩包大小（数据目录 + 额外打包项）与预计释放空间（worktree + 数据目录 + 清理项 − 压缩包）；压缩包路径与目标卷剩余空间。确认前按同一白名单再校验一次（提交后文件可能变了）。

### 11.5 归档执行与恢复

- 在 §4 的流程上扩展：`include` 中的额外项复制到数据目录的 `extra/<序号>-<名字>` 下随数据一起打包，清单 `manifest.json` 版本号升为 **3**，`extras[]` 记原绝对路径、压缩包内路径、类型与理由，`cleanup[]` 记清理项；复制失败按打包失败处理（什么都不删）。
- 删任何东西之前先复查子仓库（§12），内容变了整个归档停下：不清理、不删 worktree、不留压缩包。打包清单里接下来要删的内容（在 worktree 里或在清理项里）在复制之后又变了，同样停下（TK-675）。
- 校验通过后删除 `cleanup` 项（删除失败记入 `archive.json` 的 `failed`）：worktree 外的先删，worktree 里的在那个 worktree 复查通过后删，再删 worktree；`archive.json` 新增 `extras`（额外打包项数）与 `cleaned`（已清理的路径）。
- 恢复时 `extra/` 不当作项目数据放回；worktree 重建之后把各额外项放回原路径，**已存在的文件不覆盖**（结果里写明没覆盖的文件数），失败只报告、不让恢复整体失败（内容仍在压缩包的 `extra/` 下）。
- 旧版本（1、2）的压缩包照常恢复。

### 11.6 实现

- 共享类型与纯函数：`src/shared/archiveRequest.ts`（状态迁移、重启恢复、讨论主题、按清单估算）；
- 请求存储：`src/main/project/archiveRequestStore.ts`；流程：`src/main/controller/archiveRequests.ts`（`ArchiveRequestService`，讨论定论 / 关闭由 `contextFactory` 的 `afterSettle` / `onDiscussionClosed` 转给它）；
- 白名单：`src/main/git/archivePlan.ts`；打包 / 恢复：`src/main/git/projectArchive.ts`；
- IPC：`archiveRequestStart` / `archiveRequestCancel` / `archivePlanView` / `archiveRequestConfirm` / `listArchiveRequests` / `takeArchiveConfirm`，推送 `archiveRequests`（进行中的请求）与 `archiveConfirm`（弹确认框）；
- 界面：`ArchiveDialog`（沟通中视图 / 清单确认框 / 无 architect 时的原流程）、`ArchiveRequestBadge`（总览徽标与侧栏提示）；
- `flagship_project_archive`（agent）：有 architect 的项目同样只发起归档请求，确认弹窗里写明「不会立即归档」；
- 项目已关闭时发起归档，app 以后台方式启动该项目（整个团队，与「在后台恢复」相同），以便 architect 参与讨论。

## 12. 子仓库检查（TK-665 / D-145 第 4 节）

子仓库通常被主仓库忽略：`git worktree remove` 不会因为它们拒绝，归档也不保存，里面的内容会直接丢。所以 app 删除任何 worktree 之前（归档、删除项目勾选「删除 worktree」）都先检查，对所有项目生效，不需要登记子仓库；没有子仓库时流程不变。

**范围**：worktree 里自带 `.git` 的嵌套目录（深度 ≤ 4，含隐藏目录和构建目录，不进 `node_modules`，子仓库里的子仓库也算）。归档的清理项也会删除，不论在 worktree 还是主仓库目录里都检查（TK-675）：清理项本身是子仓库、里面含子仓库（深度从清理项算起）的按下表全部检查；清理项在子仓库内部的只看它里面未提交的改动（提交和 stash 还在）。

**算会丢的内容**（只看本机，不联网）：

| 情形 | 条件 |
|---|---|
| 未提交的改动 | 任何子仓库里有改动或未跟踪且没被忽略的文件 |
| 只在这一份里的提交 | 仓库数据随 worktree 一起删除（独立克隆、子模块）时：不在任何远端跟踪分支里，本项目不删的目录（主工作目录等）的子仓库里也找不到 |
| 只在这一份里的 stash | 同上，每条都算 |
| 不在任何分支上的提交 | 共用仓库的 worktree：HEAD 不在任何分支、标签、远端跟踪分支上 |
| 没能检查 | git 报错、超时、目录读不了、`.git` 损坏 |
| 指向会丢内容的符号链接（TK-676，TK-682 收窄） | 归档时，打包清单的项、整个数据目录、要删的 worktree 里未跟踪的链接（随未提交改动保存）里的符号链接，指向要删的内容，且目标没有随打包保存，删掉后会丢：清理项里的内容（不在 git 里）；要删的 worktree 里被 git 忽略的内容（目标是目录时，里面有这样的内容也算）。指向已提交或已跟踪的文件、会随未提交改动保存的未跟踪文件、已不存在的目标，都不提示；指向别处的不提示 |
| 套接字或管道（TK-676） | 归档的打包项里、或整个数据目录里有套接字或管道：tar 打不了，复制也会失败。worktree 里不在打包清单里的不查：git 不跟踪它们，保存改动时不会碰到 |

后两种只在归档时检查。链接只保存链接本身，不跟随打包；数据目录里归档复制出来的副本（`extra/`、`worktrees/`）不重复检查，源头已经检查过。确认「不要了」的套接字、管道在复制时跳过（打包、计数、校验用同一份规则，包括数据目录里的），清单 `discardedNested` 里记下。

**检查范围**：打包清单里的项是递归检查的，清单项位于 worktree 内时，其中的套接字、管道和链接照常检查；只有不在打包清单里的 worktree 未跟踪文件（以及数据目录之外的其他内容）不查。

这里和上表说的「打包清单」「打包项」，都指归档前提交的额外打包项（§11 的 `include`），不含默认打包的项目数据目录和各 worktree 的未提交改动。

**处理**

- 预检列出目录、子仓库、文件数或提交。用户自己处理后重试，或逐项勾选「不要了」；没确认完不能继续，也不停项目。
- 确认按内容记：从预检到删除之间内容变了，原来的确认作废，要重新确认。归档打包期间变了的，整个归档停下，什么都不删；复查通过、开始删除之后才变的，那个 worktree 和它里面的清理项不删，记入失败项。
- 归档清单已完整打包的内容不算会丢，不要求确认，也不记入 `discardedNested`：提交和 stash 要整个仓库数据都在打包清单里（借用别处对象库的仓库不算）；未提交的改动按文件算，删掉的文件、与工作区不同的暂存内容要整个仓库打包才算。只打包了一部分的仍要确认，列出没打包的文件和已打包的数量。已打包的内容在打包期间又改了，同样停下。
- 删除项目时还有没确认的项就不删；个别目录在删除前一刻变了的跳过并说明原因。
- 归档时确认的项记进 `manifest.json` 与 `archive.json` 的 `discardedNested`。
- `flagship_project_archive`（agent 直接归档）遇到这类内容时拒绝提交，由用户在界面上归档；有 architect 的项目在归档确认框里逐项确认。

代码：`src/main/git/nestedRisk.ts`（检查），`src/shared/nestedRisk.ts`（类型与文案），`src/renderer/components/NestedRisks.tsx`（逐项确认）。
