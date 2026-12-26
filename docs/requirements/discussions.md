# 讨论：主题与提问评论（D-73）

## 1. 定位

D-73 定论：项目里只保留「讨论」这一个概念。用户和 agent 不必再判断一件事该用讨论还是 Artifact。

一个讨论由三部分组成：

```mermaid
flowchart LR
    T[讨论 D-n] --> H[主题：核心内容，md 或 html，可带资源，保留每个版本，始终最新]
    T --> Q[提问评论：结构化选择题，回答后自动收起]
    T --> R[普通回复]
```

| 部分 | 写什么 | 谁来写 |
|---|---|---|
| **主题**（原「问题陈述」） | 这件事是什么、当前的方案或结论。**任何时候只看主题就能知道当前状态** | 只有 agent（architect / worker / Monitor）能改；用户在回复里提意见 |
| **提问评论** | 需要用户确认的结构化选择题，附建议答案 | agent |
| **普通回复** | 来回对话 | 用户与 agent |

**不在本文范围**：
- 「审查」讨论（D-122）：主题与普通回复照本文，另外多一块改动区（diff、版本、检查结果、按行意见），状态说法也不同，规格见 [quick-change.md](quick-change.md) §3。
- 讨论入库（讨论绑定仓库文件，主题和代码一起进 git）与 Artifact 迁移：D-74 已定论，规格见 [discussion-repo.md](discussion-repo.md)。

## 2. 主题

### 2.1 格式

- `md`（默认）：和现在的问题陈述一样，存在讨论文件 frontmatter 之后、`## 讨论记录` 之前。
- `html`（新增）：主题是一个完整的 html 页面，可以附带资源（图片、css、js）。
  - 存放：`<项目数据目录>/discussions/D-n/topic/`，里面有一个主文件和若干资源文件。主文件是 `topic/` 顶层唯一的 html，文件名为 `index.html` 或 `index.slide.html`，后者决定布局，见 §4.1。讨论文件的 frontmatter 记 `topicFormat: html`，正文主题位置写一段自动生成的纯文本摘要（`<title>` 加去掉标签后的前 500 字），供 `discussion_get`、搜索和 triage 使用；
  - 渲染：沿用 Artifact 的 html 预览，用沙箱 iframe（`sandbox="allow-scripts"`，不给 same-origin，不能访问 app 与本机文件），资源按相对路径从 `topic/` 目录提供；
  - 大小：单个文件 ≤ 10 MB，整个 `topic/` ≤ 30 MB。
- 现有讨论全部视为 `md`，不需要迁移。

### 2.2 修改与版本

- 工具 `discussion_update_topic(id, reason, content?, format?, files?)`：
  - `md`：传 `content`；
  - `html`：传 `files: [{path, content}]`，必须且只能包含一个主文件 `index.html` 或 `index.slide.html`，`path` 相对 `topic/` 目录，拒绝绝对路径、`..` 和隐藏文件；二进制资源用 `{path, fromPath}` 从本机复制，只接受图片类型；
  - 可以在 md 与 html 之间切换；
  - `reason` 必填。
- **保留现有 `discussion_edit_question` 作为别名**（等价于 `format=md`），避免旧提示词与旧会话失效。
- 每次修改都保存旧版本，沿用现有 `history/D-n/`；html 版本整个 `topic/` 目录一起存一份。自动追加一条留言「已更新主题（v<n>）：<reason>」。
- 界面里的版本对比：md 保持现在的差异高亮；html 两版并排显示（各自一个 iframe），不做逐行差异。
- 讨论定论（settled）后仍然**允许**更新主题，用来写最终结论。这一点改变了现有规则（现在已定论的讨论拒绝修改）。

### 2.3 agent 的义务：主题始终保持最新

写进公共提示词与 architect 提示词：

- 新建讨论时，主题只写核心内容，不夹带待回答的选择题；
- 用户回答了提问、方案或结论发生变化后，**在同一轮里**更新主题，再做别的事；
- 讨论定论前，主题必须已经是最终结论，下一次有人只读主题就能照着执行。

## 3. 提问评论

### 3.1 形态

- 提问评论是讨论记录里的一条留言，带结构化选择题，沿用现有表单格式（`src/shared/discussionForm.ts` 的 `flagship-form` 隐藏注释）。
- **主题里不再出现表单。** 已有讨论问题陈述里的旧表单照常可答，兼容保留。
- 判断是否已回答：之后有用户回复带 `flagship-form-answer`，且 `form` 指向这条评论（`entry-<i>`）。
- 已回答的提问评论**自动收起**成一行摘要，如「✓ 已回答 3 题：q1 A · q2 D · q3 其他」，点开后显示原题和答案。未回答的提问评论保持展开，并在讨论列表与详情顶部提示「有 N 条待回答的提问」。
- 同一讨论可以有多条提问评论；后发的不会让先发的失效。

### 3.2 工具接口

| 工具 | 变化 |
|---|---|
| `question_to_user(title, body, questions?)` | `body` 作为主题；有 `questions` 时，**另起一条提问评论**，不再附到主题里 |
| `discussion_create(title, body, needsUser, questions?)` | 新增可选 `questions`，规则同上 |
| `discussion_reply(id, body, questions?, status?)` | 带 `questions` 的回复就是一条提问评论（与现在一致） |
| `discussion_get(id)` | 每条提问评论标出「已回答 / 未回答」，并附上答案摘要 |

### 3.3 状态

- `needs-user` 的判定：讨论里**有未回答的提问评论**，或 agent 显式设为 `needs-user`（无选择题的开放式问题）。
- 所有提问评论都已回答、用户也已回复后，app 照旧自动改为 `answered`。
- 其余状态（`discussing` / `settled`）与现在一致。
- **`closed`（已关闭 / 作废，D-95，TK-469）**：与 `settled`（有结论）区分——不再讨论、没有结论。
  - 关闭必须写原因：`discussion_reply(id, body=原因, status="closed")`，body 不能为空；界面里在详情「⋯」菜单选「已关闭」后填原因。
  - 关闭不检查结论，也不提交绑定文件的草稿（草稿留在本机）。任何状态都可以关闭；关闭后传别的 `status` 可重新打开；用户在已关闭的讨论里回复，自动重新打开为 `answered` 并照常投递。
  - 界面：归入右栏「已归档」组（立即归档，不等 20 分钟），带灰色「已关闭」标签；筛选、搜索、概览都识别该状态。
  - 挂起任务：`waitFor.discussions` 里的讨论被关闭**不会**自动解除任务；app 给任务追加备注「D-n 已关闭（原因）」并通知 architect 决定（改条件 / 解除 / 取消）。
  - needs-user 超时：讨论停在等待回答超过 7 天（设置页「任务与巡检」可调，默认 10080 分钟），app 提醒 architect 一次（催问或关闭）；用户回复后重新计时。

```mermaid
stateDiagram-v2
    [*] --> needs_user: 提问
    [*] --> discussing: 创建
    needs_user --> answered: 用户回复
    answered --> discussing
    answered --> needs_user: 追问
    answered --> settled: 有结论
    discussing --> settled
    settled --> discussing: 重新打开
    needs_user --> closed: 作废（写原因）
    answered --> closed
    discussing --> closed
    settled --> closed
    closed --> discussing: 改状态重开
    closed --> answered: 用户回复自动重开
```

### 3.4 用户回复的投递：app 直接发给订阅者，不经 triage（D-84 q1，TK-426）

以前用户在讨论里的回复先注入 triage，再由 triage 用 SendMessage 转给订阅者（纯机械中转，多一跳、多一次模型调用）。现在由 app 直接投递：

- **触发**：用户回复讨论（含提问表单作答、`needs-user → answered`、主入口 @ 文件产生的回复）。
- **收件人**：讨论的订阅者里真实存在的会话。用户、app 事件 actor（含历史名 `flagship`）、已不存在的会话名跳过；triage 不处理讨论，也不收（即使它订阅了）。**没有任何可用的订阅者时回退为 architect**。
- **内容**：`[flagship-event] 用户回复了 D-n《标题》。回复内容：` + 回复全文（表单作答是组装好的逐题答案）。订阅者休眠先唤醒；同一讨论连续回复各发一条。triage 不再收到这类事件。
- **投递时机（D-132，TK-582）**：用户的回复按用户消息处理——收件会话忙碌时也立即写出；还没写出（终端未就绪、限额等）的落盘，app 重启后恢复投递，写出后删除。只有用户回复如此：「已回答」提醒、超期提醒等其他 app 事件仍排队到空闲再写。
- **「已回答」超时提醒**：讨论停在 `answered` 超过阈值（默认 30 分钟，以 `updatedAt` 为准）时，同样直接发给订阅者（回退 architect），提醒处理并更新状态（没有后续问题改 `settled`，还需用户回答用 `needs-user`，需会话间继续讨论用 `discussing`）；不改状态、每轮只提醒一次。
- **skill 请求的注入格式**：用户在主入口输入 `/名字 参数`（skill 请求）时，注入 triage 的整条消息是 `[input #n]（可带 [to: …] 等标记）` + 换行 + 用户原文，`/名字` 在**第二行行首**，不再带 `› ` 前缀（原先正文以 `/` 或 `!` 开头会被加 `› `，导致 triage 识别不出）；整条注入以 `[` 开头，不会被终端当作斜杠命令。triage 按「正文第一行以 `/名字` 开头」识别并转交，转给目标会话时写成 `用户消息：/名字 参数`。没有 `[input #n]` 头的 app 通知（`notice`）仍保留 `› ` 防护。

实现：`src/main/project/discussionNotice.ts`（收件人与文案）、`InjectionService.notifyDiscussionReplied / remindDiscussionAnswered`（`src/main/controller/injection.ts`）。

### 3.5 结论区与讨论 ↔ 任务关联（D-95 A + B，TK-468）

背景见 [discussion-lifecycle.md](discussion-lifecycle.md) §4–§5：决定散落在主题、回复和任务进展里，用户补充靠 architect 手抄，一忘就违背决定。

**结论区（A）**

- 约定主题末尾有一段 `## 结论`（html 主题为 `<h2>结论</h2>`），写清最终决定；到下一个一级 / 二级标题为止，三级及以下标题属于结论内容。
- agent 用 `discussion_reply(status="settled")` 定论时，app 校验主题里有**非空**的结论段，没有就拒绝（回复也不写入），提示先用 `discussion_update_topic` 写结论。
  - 只在从别的状态**进入** settled 时校验：已经 settled 的历史讨论不受影响；
  - 用户在界面上改状态不校验（用户的决定）；
  - 绑定文件的讨论，结论段是主题的一部分，随文件入库。
- 讨论详情在主题上方用卡片高亮结论段（md 主题）：已定论显示「✓ 结论」，未定论显示「结论（草拟，尚未定论）」。

**双向关联（B）**

- 任务字段 `discussions: string[]`（D-n 列表）：`task_create` / `task_update` 传入，`task_update` 整体替换、空数组清除；讨论号必须存在（`d-3` 规范化为 `D-3`，去重）；修改自动记进展「关联讨论 A → B」。
- 挂起等待的讨论（`waitFor.discussions`）自动算作关联。
- 展示：
  - 讨论详情「关联任务」：任务号（可点击跳转）、标题、状态、负责人；`discussion_get` 输出「关联任务：…」；
  - 任务详情「💬 关联讨论」：讨论号（可点击跳转）与状态；`task_get` 输出「关联讨论：…」。

**自动同步**

对所有关联的**未收尾**任务（todo / in_progress / review / rejected / blocked；已合并、已发布、已完成、已取消的不动）：

| 触发 | 进展记录（actor 为 app） |
|---|---|
| 用户回复或表单作答（含主入口 @） | `用户在 D-n 回复：` + 原文（每行缩进成引用，超过 600 字截断并注明「全文见 D-n」） |
| 讨论进入 settled（agent 定论或用户在界面上定论） | `D-n 已定论，结论：` + 结论段；没有结论段时写「主题里没有「结论」段，详见讨论主题」 |

- 有负责人的任务：app 先唤醒负责人（休眠时），再投递一条短消息（带任务号与讨论号，请它 `task_get` 核对），沿用注入队列（忙碌时排队）。
- review 中的任务另外提醒 reviewer：合并前核对这条新进展。
- 同步失败只记日志，不影响回复与定论本身。
- architect 不再手抄用户补充；用户补充改变了任务范围时，仍要 `task_update` 改任务正文。

实现：`src/shared/discussionLinks.ts`（关联判定、结论段解析、同步文案）、`src/main/project/discussionTaskSync.ts`（同步与通知）、`BoardStore.afterSettle`（定论钩子）、`InjectionService.notifyDiscussionReplied`（回复触发）。

**任务 → 讨论的同步（本机看板 D-10）**

上面是「讨论 → 任务」方向；反方向原来没有任何同步，也没有把关：讨论里派出的调研任务做完、合并了，结论却经常没有回到讨论里。补上下面这套，按关联讨论**当时的状态**分两种：

| 关联讨论的状态 | 谁把结果写进讨论 | 何时 | Architect |
|---|---|---|---|
| 开着的（needs-user / answered / discussing） | 做任务的负责人 | 请求合并或标记完成**之前**，app 把关 | 不叫醒 |
| 已定论或已关闭（settled / closed） | Architect | 任务合并或标记完成**之后**，app 叫醒 | 叫醒 |

一个任务同时关联着开着的和已定论的讨论时，两行都走。

- **把关（开着的讨论）**：
  - 入口：`merge_request`，以及 `task_update` 把任务改成 `done` 时；在改任务状态之前检查。
  - 范围：任务的 `discussions` 加上挂起等待的 `blockedOn.discussions` 里状态是开着的那些。
  - 规则：任务负责人自 `dispatchedAt`（没有就用 `createdAt`）以来，必须在**其中至少一条**里回复过；没有就拒绝，任务状态不变。
  - 拒绝信息写明三件事：关联着哪些开着的讨论、回复里要有什么（调研类：结论摘要、调研文档路径、需要用户决定的事项；其他：一句话说明做了什么；不要改讨论状态、不改主题）、做完再来做什么（`merge_request` / `task_update(status="done")`）。
  - 只关联已定论 / 已关闭的讨论、或没有关联讨论时不设这道关。Architect 自己执行的任务同样适用。
  - 这道关与「用户留言都要回复过才能请求合并」（TK-130）在同一个位置。
- **自动记录（任何状态的关联讨论）**：任务合并（合并结果为已合并）或标记完成时，app 在**每条**关联讨论的记录里写一条「TK-n《标题》已合并」/「TK-n《标题》已标记完成」，作者是 app，不耗 token，不改变讨论状态。
  - 同一个任务的同一个终态只写一次：重复的事件、app 重启后的重放都不会写出第二条（靠记录本身判断，标题后来改了也能认出来）。
- **叫醒 Architect（已定论 / 已关闭的讨论）**：同一次完成里，任务关联着已定论或已关闭的讨论时，app 唤醒 Architect（休眠先唤醒，忙碌或限额中按注入队列的现有规则排队），**每个任务只发一条消息**，列出全部这样的讨论号，请它在每条讨论里用 `discussion_reply` 回一句执行结果，不改变讨论状态、不改主题。
  - 任务的负责人就是 Architect（自己执行的任务）时不发；项目没有 Architect 会话时跳过、不报错。
- **不做的情况**：被取消、被打回的任务不写记录也不叫醒。
- 写记录或通知失败只记日志，不影响任务本身。

实现：`src/main/project/taskDiscussionSync.ts`（把关、记录与去重、给 Architect 的消息）、`src/main/mcp/tools.ts`（`merge_request` / `task_update` 调用把关）、`src/main/controller/projectLifecycle.ts`（任务事件触发记录与叫醒）。

## 4. 界面

### 4.1 html 主题的布局：按主文件扩展名决定（D-73）

| 主文件 | 布局 | 表现 |
|---|---|---|
| `*.slide.html` | **固定 16:9** | 主题钉在详情面板顶部，不随滚动移动；讨论记录在下方单独滚动 |
| 其余（`.html`、`.md` 等） | **流式** | 主题高度自动等于内容高度，没有内部滚动条；讨论记录排在主题后面，一起滚动 |

- **流式 html 的高度自适应**：
  - 沙箱 iframe 没有 same-origin 权限，外层读不到内容高度。app 提供 html 时注入一小段脚本，用 `ResizeObserver` 监听 `document.documentElement` 的高度，通过 `postMessage({type: 'flagship-topic-height', height})` 报给外层；
  - 外层只接受 `event.source` 等于这个 iframe 的消息，把高度限制在 120–20000px 后设给 iframe；
  - 注入的脚本只报告高度，不改变沙箱权限；
  - 5 秒内没有收到报告时，回退为占面板高度 60%、内部可以滚动。
- **固定 16:9**：
  - 宽度撑满面板，高度 = 宽度 × 9/16；
  - 默认最多占详情面板高度的 **60%**，超出时等比缩小、左右留白；
  - 主题与讨论区之间有分隔条，拖动调整这个上限，**按讨论记住**（存在界面本地状态里，不写进讨论文件）。
- **全屏按钮**：两种布局都有。在当前窗口内把主题放大到全屏（浏览器 Fullscreen API，按 Esc 退出），适合放映 slides；不另开窗口（TK-383 实现时定，TK-386 记录）。
- md 主题一律是流式。
- **Artifact 的 html 预览保持现状**，不换成这个组件（D-73）。

### 4.2 其他

- 讨论详情顶部是主题（md 渲染，或 html 用 iframe），标题旁显示主题版本号 `v<n>` 和更新时间，点击查看历史版本与对比。
- 主题下方是讨论记录，与主时间线用同一个组件，另外折叠显示关联任务的事件（TK-561，见 [unified-timeline.md](unified-timeline.md) §4）。已回答的提问评论收起，未回答的展开并高亮。
- 用户**不能**在界面里直接编辑主题，只能回复。
- 讨论列表卡片显示「待回答 N 题」。

## 5. 与 Artifact 的关系

- D-74 已定论并上线后端（TK-390）：Artifact 迁移成绑定仓库文件的讨论，`artifact_*` 工具取消（调用返回错误并指向对应的讨论工具），`.discussion.json` 在迁移时删除，见 [discussion-repo.md](discussion-repo.md) §7。
- Artifact 面板与项目设置里的「Artifact 目录」在界面任务（TK-391）里移除；在那之前面板仍可浏览文档，面板里的发言进入绑定该文件的讨论。

## 6. 任务拆分

1. 后端 + MCP 工具 + 提示词：html 主题存储、`discussion_update_topic`、版本、提问评论的创建与「是否已回答」判定、`needs-user` 判定、`question_to_user` / `discussion_create` 改造、公共与 architect 提示词规则（2 级）。
2. 界面：html 主题渲染与版本对比、提问评论收起与摘要、列表「待回答 N 题」、e2e（3 级，依赖 1）。
