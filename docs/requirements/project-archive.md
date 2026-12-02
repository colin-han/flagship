# 项目归档：释放磁盘空间（D-69）

## 1. 目标

归档项目时尽量释放磁盘空间，同时**不丢失无法恢复的数据**；以后恢复（unarchive）时，项目回到归档那一刻的状态（未提交的改动除外，见 §2）。

TK-209 的旧归档只关闭项目、隐藏项目，不释放空间。**新归档完全取代旧归档**（D-69 q5），界面上的「归档 / 取消归档」入口和 `flagship_project_archive`（R2）工具都改走本流程。

空间主要占在各会话的 worktree 上（每个 worktree 各有一份 `node_modules` 和构建产物，flagship 本身约 6 GB）；项目数据目录 `<数据目录>/projects/<slug>/` 一般只有十几 MB。

## 2. D-69 的决定

| # | 问题 | 决定 |
|---|---|---|
| q1 | worktree 里有未提交的改动 | **直接丢弃**。预检时列出哪些 worktree 有未提交改动（文件数），用户在确认弹窗里能看到「这些改动会被丢弃」 |
| q2 | Claude Code 会话记录（`~/.claude/projects/`） | **不动**，留在原处。恢复时 worktree 重建在**原路径**，`--resume` 和成本统计继续可用 |
| q3 | 已合并的任务分支 | **保留**，不删任何分支 |
| q4 | 压缩包存放位置 | `<数据目录>/archives/`，设置页可以改（新增应用设置 `archiveDir`，空 = 默认） |
| q5 | 旧的「归档」 | 用新归档替换 |

## 3. 不会动的东西

- 主仓库目录（`repoPath`，即集成目录）、主工作分支、所有分支与提交都不动；
- Claude Code 会话记录（q2）；
- 删除 worktree 用 `git worktree remove --force`（或等价操作），只删工作目录与 `.git/worktrees/<名>` 元数据，**提交都留在仓库里**；
- **detached HEAD 保护**：worktree 处于 detached HEAD、且该提交不在任何分支上时，归档前先建 ref `refs/flagship-archive/<slug>/<会话名>` 指向它，避免提交变成悬空对象被 gc 掉；清单记录这个 ref，恢复时用它检出，恢复成功后删除该 ref。

## 4. 归档流程

```mermaid
flowchart TD
    A[用户点「归档」/ agent 调 flagship_project_archive 并获允许] --> B[预检 archivePreview]
    B --> C{确认弹窗：worktree 列表、有未提交改动的会被丢弃、预计释放空间、压缩包位置}
    C -->|取消| Z[不做任何事]
    C -->|确认| D[关闭项目：停全部会话 / Monitor 脚本 / scheduler 触发]
    D --> E[写清单 manifest.json：每个 worktree 的会话、路径、分支、HEAD]
    E --> F[打包项目数据目录 → archives/slug-时间戳.tar.gz]
    F --> G[校验：重新列出压缩包内容，与清单里的文件列表、条数一致]
    G -->|失败| X[删除不完整的压缩包，项目保持「已关闭、未归档」，报错]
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

- 整个 `<数据目录>/projects/<slug>/`（任务、讨论、事件日志及其 `.bak`、附件、memory、Monitor / scheduler 及历史、阶段、prompts、mcp 配置、sessions.json 等），排除 `*.lock`；
- `manifest.json`：

```json
{
  "version": 1,
  "slug": "flagship",
  "archivedAt": "2026-12-01T10:00:00.000Z",
  "appVersion": "0.3.64",
  "repoPath": "/Users/…/flagship",
  "mainBranch": "develop",
  "worktrees": [
    { "session": "flagship-w-1", "label": "W-1（W-H-1）", "path": "/Users/…/flagship-worktrees/w-1",
      "branch": "task/TK-365-…", "head": "abc123…", "detachedRef": null, "dirtyFiles": 0 }
  ],
  "files": 1234
}
```

格式用 `tar.gz`（系统 `tar`，macOS 自带 bsdtar）。先写到 `<archiveDir>/.<名>.partial`，校验通过后改名为正式名，避免留下看似完整的半成品。

### 4.3 归档后的项目数据目录

只保留：

- `project.json`（加 `archived: true`）；
- `archive.json`：压缩包绝对路径、归档时间、释放空间、worktree 数、清单摘要（界面展示用，不必解包）。

项目列表里的已归档项目（「显示已归档」开关沿用）显示归档时间、释放了多少空间，并提供「恢复」按钮。

### 4.4 失败处理

- 打包或校验失败：删除 partial 文件，不删任何 worktree 或数据，项目保持已关闭、未归档，界面提示原因；
- 删除 worktree 时个别失败（如文件被占用）：继续删其余的，失败项记入 `archive.json` 的 `failed` 与时间线，项目仍标记为已归档（数据都已在压缩包里）；恢复时对已存在的 worktree 目录走复用逻辑（`ensureWorktree` 的 reused）；
- 整个过程串行执行（与删除项目共用 `windowState.serial`），同一项目不能同时归档 / 恢复。

## 5. 恢复流程（unarchive）

```mermaid
flowchart TD
    A[已归档项目点「恢复」] --> B[读 archive.json，检查压缩包存在；不存在则报错并提示路径]
    B --> C[解包到临时目录，校验 manifest.json]
    C --> D[把数据文件放回 projects/slug/，不覆盖 project.json]
    D --> E[按清单逐个重建 worktree：原路径、原分支；detached 的用 refs/flagship-archive 检出]
    E --> F[对新建的 worktree 跑项目的 worktreeSetup 钩子]
    F --> G[清除 archived 标记，删除 archive.json；压缩包改名为 *.restored.tar.gz 保留]
    G --> H[项目回到「已关闭」，用户打开时会话按需启动]
```

- 分支已不存在（被人删掉）：从清单里的 HEAD 提交建同名分支；HEAD 提交也不存在时跳过该 worktree，记入结果，会话下次启动时按常规逻辑新建 worktree；
- 原路径已被别的东西占用（非该仓库的 worktree）：跳过并报告，不覆盖；
- 恢复成功后压缩包**不删**，改名为 `*.restored.tar.gz`，由用户自己清理（界面在恢复完成提示里给出路径）；
- 恢复后不自动打开项目，与旧的取消归档行为一致。

## 6. 接口

- IPC：`project:archivePreview(slug)` → 预检结果；`project:archive(slug)` → 归档结果（释放空间、压缩包路径、失败项）；`project:unarchive(slug)` → 恢复结果。长操作期间推送进度事件（阶段 + 当前项），界面显示进度；
- `flagship_project_archive(archived, reason)`（R2）：确认弹窗里展示预检摘要（worktree 数、会被丢弃的未提交改动、预计释放空间），允许后执行同一流程；
- 应用设置 `archiveDir`（可选，绝对路径；空 = `<数据目录>/archives/`），设置页可选目录。

## 7. 任务拆分

1. 后端：预检、归档、恢复服务 + IPC + agent 工具改造 + 测试（1 级）；
2. 界面：确认弹窗（预检结果）、进度、已归档项目的恢复入口与结果提示、设置页 `archiveDir`、e2e（3 级，依赖 1）。

## 8. 实现（TK-371）

- 核心：`src/main/git/projectArchive.ts`（`previewArchive` / `archiveProjectData` / `restoreProjectData`，打包用系统 `tar`，目录大小用 `du -sk`，剩余空间用 `statfs`；三者可注入以测试）；共享类型与文案：`src/shared/projectArchive.ts`。
- 生命周期：`ProjectLifecycleService.archivePreview / archiveProject / unarchiveProject`，整个归档（含关闭项目）与恢复在 `windowState.serial` 内执行；`setProjectArchived` 改走新流程；打开已归档项目时先自动恢复。旧式归档（没有 `archive.json`）恢复时只清标记。
- 归档前往事件日志写一条「项目归档」（随数据打包），恢复后再写一条「项目已从归档恢复」（重建 / 跳过的 worktree、压缩包新路径）；详细结果同时写 app 日志。
- 主仓库不可用（`git worktree list` 失败）时跳过 worktree，只归档数据。
- IPC：`archivePreview` / `archiveProject` / `unarchiveProject`，进度推送 `archiveProgress`（`{ slug, op, phase, item? }`）。
- 应用设置 `archiveDir`（绝对路径）；`resolveArchiveDir` 空 = `<数据目录>/archives/`。设置页 UI 由界面任务做。
- agent 工具 `flagship_project_archive`：确认弹窗「之后」一栏带预检摘要（`archivePreviewSummary`）；预检失败（如空间不足）时拒绝提交。
