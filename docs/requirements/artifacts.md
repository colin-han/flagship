# Artifact（项目文档）

> D-64：TK-339 后端，TK-340 界面。
>
> **已被取代**：D-74（2026-12-03）把 Artifact 迁移成「绑定仓库文件的讨论」，见 [discussion-repo.md](discussion-repo.md)。TK-390 起 `artifact_*` 工具、讨论暂存与每日入库、`.discussion.json` 均已取消；界面（列表、预览、设置项）在 TK-391 移除。本文只作历史记录。

每个项目可以配置一个 **Artifact 目录**。在 Flagship 里提到 artifact，指的就是这个目录下的一个文档。

用户可以在右栏浏览、搜索、Pin 文档，在详情面板预览（md / html），并就文档提问或要求修改。处理由 architect 负责。修改直接提交到主工作分支，不走任务分支和合并请求。

## 配置

- 项目配置 `artifactDir`：仓库内的相对路径，例如 `docs/artifacts`。在项目设置里填写。
  - 不能是绝对路径、仓库根目录，不能含 `..`，也不能在 `.git` 里。
  - 保存时会规范化，去掉首尾的 `/` 与 `./`。
  - **目录不存在时保存会自动创建**（TK-351）：在主工作目录（`repoPath`）里 `mkdir` 出对应路径（含多级），只建目录，不写占位文件、不提交 git（空目录不入库，第一份文档入库时才被跟踪）。
    - 已存在但是文件（或路径中间一级是文件）：拒绝保存。
    - 解析符号链接后必须仍在主工作目录之内、不能是主工作目录本身、不能落进 `.git`；否则拒绝保存，并删除本次新建的空目录。
    - 设置页保存成功后提示「已创建目录 <路径>」；被拒绝时在设置页显示原因。
- 没有配置时，不显示 Artifact 相关界面，`artifact_*` 工具报「未配置」。
- 文档以**主工作目录**中的文件为准。主工作目录即 `repoPath`：检出主工作分支、由 reviewer 在其中合并的目录。

## 识别规则

- 只识别 `.md`（`.markdown`）和 `.html`（`.htm`）文件。
- 忽略以 `.` 开头的文件或文件夹，以及 `node_modules`。
- **根目录**下的每个 md / html 是一个**单文件文档**。
- **非根文件夹**的顶层恰好有一个 md / html 时，整个文件夹算**一个文档**（文件夹文档）：
  - 主文件就是这个 md / html；
  - 文件夹里的其他文件和子文件夹都是资源（图片、js、css 等），`.discussion.json` 也算资源；
  - 文件夹里只有一个 md 时同样按文件夹文档处理。因此，加上讨论文件后文档 id 不会变。
- 其他文件夹（顶层有 0 个或 ≥2 个 md / html）不算文档：
  - 其中每个 md / html 都是单文件文档；
  - 子文件夹继续按同样的规则往下找。
- **文档 id**：相对 `artifactDir` 的路径。单文件文档用文件路径（如 `notes/a.md`），文件夹文档用文件夹路径（如 `report`）。
- **标题**：md 取第一个一级标题 `# …`（跳过代码块），html 取 `<title>`。都没有时，单文件文档用去掉扩展名的文件名，文件夹文档用文件夹名。
- **更新时间**：单文件文档取文件的 mtime，文件夹文档取文件夹内所有文件（不含讨论文件）的最大 mtime。
- 列表排序：Pin 的在前，其余按更新时间倒序。
- 搜索匹配标题、路径和内容：
  - 不区分大小写，空格分隔的多个词都要命中；
  - html 先去掉 script、style 和标签再匹配；
  - 主文件内容按 mtime 缓存在内存里。

## 讨论文件

关于一个文档的讨论，存放在文档旁边一个同名的 `.discussion.json` 里：

- 单文件文档 `a/b.md` → `a/b.discussion.json`；
- 文件夹文档 `report/`（主文件 `index.html`）→ `report/index.discussion.json`。

格式如下（`actor` 是 `user` 或会话名）：

```json
{ "version": 1, "doc": "<文档 id>", "messages": [{ "at": "<ISO 时间>", "actor": "user", "body": "…" }] }
```

讨论文件不出现在文档列表里。`artifact_write` 不能直接写讨论文件，讨论只能由 app 入库。

## 讨论暂存与入库

- 用户在文档面板发言（或在主入口 `@文档`）、agent 用 `artifact_reply` 回答，都**先写入数据目录**的 `<项目数据目录>/artifacts/state.json`，不进仓库。
  - 这个文件同时保存 Pin 列表。
  - 与 TK-339 设计稿的差别：所有文档的暂存集中在一个文件里，没有按文档分成 `<id>.pending.json`。原因是文档 id 含 `/`。
- **讨论历史** = 仓库里的 `.discussion.json` + 暂存内容，按时间合并后展示。暂存的条目带 `pending` 标记，界面可以显示「未入库」。
- **入库**：把暂存内容与仓库里已有的 `.discussion.json` 按时间合并（同一时间、同一发言人、同一内容的只留一条），写入文件并提交，然后清空暂存。入库有两个时机：
  1. `artifact_write` 更新文档时，该文档的暂存讨论与文档在**同一个提交**里入库；
  2. **每天本地时区 00:00**，所有还有暂存的文档统一入库，作为**一个提交**，提交信息为 `docs(artifact): 每日入库：N 个文档的讨论`。
     - 项目打开时安排定时器。
     - 项目打开时，如果发现今天 00:00 之前的暂存（例如当时 app 没开），立即补做，提交信息为「补做每日入库」。
- 暂存对应的文档已经不存在时（例如被外部删除），保留暂存，不入库。

## 写入与提交（app 代写）

agent 不直接修改主工作目录。写入、改名、入库都由 app 在主工作目录完成，避免与 reviewer 合并或 `release.sh` 冲突。

1. **加锁**：创建 `<git common dir>/flagship-artifact.lock`（原子创建，写入 pid 和时间）。
   - 锁文件超过 30 分钟仍在，视为进程崩溃的遗留，直接清除。
   - 本进程内对同一仓库的提交另外串行执行。
2. **取得锁后检查**，以下任一情况都不能提交：
   - 存在 `flagship-release.lock`（发布同步中）；
   - 主工作目录存在 `MERGE_HEAD`（reviewer 正在合并）；
   - 主工作目录当前不在主工作分支。

   不能提交时先放开锁，等待后重试。等待用指数退避：从 1 秒起倍增，单次最长 60 秒，总共约 10 分钟，超时报错给调用方。
3. **写文件**：写入路径必须规范化，并校验位于 `artifactDir` 内。绝对路径、`..`、`.git` 段、空路径一律拒绝。
4. **提交**：
   - `git add` / `git commit` 只针对涉及的路径（`--literal-pathspecs`，pathspec 提交），不影响主工作目录里的其他改动；
   - 磁盘上已不存在的路径（删除、改名的旧路径）从索引移除后一并提交；
   - 这些路径没有变化时不提交；
   - 提交信息为 `docs(artifact): <summary>`；
   - 不 push，不跑 lint / test（pre-commit 钩子对 md / json 本就放行），不使用 `--no-verify`。
5. 放开锁。

与发布脚本、reviewer 的配合：

- **release.sh**：同步 develop 前先写发布锁，再等 artifact 锁消失，最多等 `ARTIFACT_LOCK_WAIT` 秒（默认 60）。仍在就不动 develop，并给出提示。app 看到发布锁会让路，所以两边不会互相卡死。
- **reviewer**：看到 `flagship-artifact.lock` 时暂缓合并，做法同发布锁。主工作目录里出现 `docs(artifact): …` 提交属于正常情况。

## 改名

`artifact_rename(doc, newPath)`，或在界面上改名：

- 单文件文档的 `newPath` 是新的文件路径，扩展名必须仍是 md / html。文件夹文档的 `newPath` 是新的文件夹路径。目标已存在时报错。
- 已被跟踪的文件用 `git mv` 移动，未被跟踪的直接移动：
  - 单文件文档的讨论文件同步改名；
  - 文件夹文档的讨论文件在文件夹里，随文件夹一起移动。
- 讨论文件里的 `doc` 字段同步更新。暂存讨论和 Pin 改用新 id。最后提交，提交信息为 `docs(artifact): 改名 <旧 id> → <新 id>`。
- 移动后按识别规则重新确定 id。例如把 `a.md` 移进一个新文件夹 `sub/`，`sub` 里只有它，于是成为文件夹文档 `sub`。

## 交给 architect

- 用户在文档面板发言（IPC `artifactSend`），或在主入口 `@文档`（界面调用同一个接口）时：
  1. 这条发言记入该文档的暂存讨论；
  2. 主入口时间线记一条 `user_input`，`targetRef` 为 `artifact:<id>`，收件人为 architect；
  3. 消息经 triage 原样转给 architect，首行是 `[关于 artifact <id>]`。机制同 `@阶段`，triage 不分诊。
- architect 的处理方式（`resources/prompts/architect.md`「关于 Artifact」）：
  - 先用 `artifact_get` 读取；
  - 回答用 `artifact_reply`；
  - 小改动用 `artifact_write` 直接改；
  - 大改动拆成任务，任务正文写明文档路径；
  - 改名用 `artifact_rename`。
- **授权 worker**：worker 调用 `artifact_reply`、`artifact_write`、`artifact_rename` 时必须传 `task=TK-n`，且这个任务同时满足：
  - 负责人是该 worker；
  - 状态为执行中；
  - 标题或正文提到该文档的路径。

  只改文档、没有代码改动的任务，完成后用 `task_update(status="done")` 关闭。

## MCP 工具

| 工具 | 权限 | 说明 |
|---|---|---|
| `artifact_list(query?)` | 所有角色 | 列表；带 query 时按标题与内容搜索 |
| `artifact_get(doc)` | 所有角色 | 主文件全文 + 讨论历史（含未入库的） |
| `artifact_reply(doc, body, task?)` | architect / 授权 worker | 回答，写入暂存讨论 |
| `artifact_write(doc, files:[{path, content}], summary, task?)` | architect / 授权 worker | 写入或新建文档并提交。`doc` 为已有文档 id 时，它的暂存讨论在同一提交入库；为不存在的路径时视为新建 |
| `artifact_rename(doc, newPath, task?)` | architect / 授权 worker | 改名或移动，并提交 |

## 给界面的 IPC（TK-340 使用）

| 接口 | 用途 |
|---|---|
| `artifactList()` | 列表：标题、路径、类型、mtime、是否 Pin、未入库的讨论条数。未配置 Artifact 目录时返回 `null` |
| `artifactSearch(query)` | 搜索，返回命中字段与内容片段（列表搜索框、⌘P「文档」分组） |
| `artifactGet(id)` | 读取内容与讨论历史 |
| `artifactSend(id, text, attachments?)` | 发言，并交给 architect |
| `artifactPin(id, pinned)` | Pin / 取消 Pin |
| `artifactRename(id, newPath)` | 改名，返回新 id |
| `artifactPreviewUrl(id)` | 主文件的预览地址 |
| `onArtifactsChanged` 推送 | 写入、改名、讨论变化、外部修改时推送。外部修改由打开的项目每 5 秒轮询一次发现 |

## 预览协议

- 自定义协议的地址为 `flagship-artifact://<slug>/<文档 id 的 base64url>/<相对路径>`。在 app ready 之前注册为 standard / secure，所以相对路径的 js、css、图片能按目录解析。
- 只能读取该文档的**资源目录**：文件夹文档是文件夹本身，单文件文档是主文件所在的目录。
- 越界请求一律拒绝：路径段含 `..`、真实路径（解析符号链接后）不在资源目录内、文档不存在，都返回 403 / 404。
- 界面用 sandbox iframe 加载 html：允许脚本，但不给 `allow-same-origin`，也不暴露 preload。renderer 的 CSP 需要放行 `flagship-artifact:`（`frame-src` / `img-src`），在 TK-340 里调整。
