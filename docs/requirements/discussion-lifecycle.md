# 话题的生命周期、MCP 工具与提示词

> 目的：梳理「话题」从创建到归档的完整生命周期、相关 MCP 工具和各角色提示词里的规则，找出用得不好的地方，定下改进方向。
> 前置规格：[discussions.md](discussions.md)（D-73 正文与提问评论）、[discussion-repo.md](discussion-repo.md)（D-74 话题入库）。本文只讨论「怎么用好」，不重复两份规格的细节。
> 12-08：方向 E（话题分级）按用户要求拆到 **D-98** 单独话题。

## 1. 现状：生命周期（12-08）

```mermaid
stateDiagram-v2
    [*] --> discussing: discussion_create(needsUser=false)
    [*] --> needs_user: question_to_user / discussion_create(needsUser=true)
    discussing --> needs_user: agent 提问（questions）或显式设置
    needs_user --> answered: 用户回复 / 表单作答（app 自动）
    answered --> needs_user: agent 追问
    answered --> discussing: 会话间继续
    answered --> settled: agent 确认无后续
    discussing --> settled
    settled --> discussing: 有新意见，重新打开
    settled --> 归档: 已定论满 20 分钟（界面折叠，非状态）
```

- **状态只有 4 个**：`discussing` / `needs-user` / `answered` / `settled`。「已归档」只是界面分组，不是状态。
- **绑定文件的话题**（D-74）：正文改动先是本机草稿，`settled` 时由 app 提交一次。
- **用户回复的投递**：app 直接发给订阅者（D-84），没有订阅者时发给 architect；停在 `answered` 超过 30 分钟会提醒。
- **与任务的关系**：
  - `waitFor.discussions` 等话题定论后自动解除挂起（同时写了「还要等的事」`reason` 的不自动开工，通知 Architect 核对；D-150 取代 D-83 q3，见 [dispatch.md](dispatch.md) §4.9.2）；
  - 用户补充的决定由 architect 手工抄进任务，再通知 worker。

## 2. 现状：MCP 工具

| 工具 | 作用 |
|---|---|
| `question_to_user(title, body, questions?)` | 新建 needs-user 话题，选择题另起提问评论 |
| `discussion_create(title, body, needsUser, questions?, repoPath?)` | 新建话题，可绑定文件 |
| `discussion_reply(id, body, status?, questions?)` | 回复 / 提问 / 改状态 |
| `discussion_update_topic(id, reason, content? / files?)` | 更新正文（md / html / text），保留版本 |
| `discussion_bind(id, repoPath \| null)` | 绑定 / 改路径 / 解绑文件 |
| `discussion_get` / `discussion_list(status?, bound?)` | 读取 / 列出 |
| `discussion_subscribe(id)` | 订阅：之后用户的回复直接投递给自己 |

## 3. 现状：提示词里的规则

- **common.md**：需要用户决定的一律用 `question_to_user`，或者在已有话题上用 `discussion_reply(status="needs-user")`；有选择题时用 `questions`。
- **architect.md**：
  - 正文始终保持最新；
  - 新话题另建话题；
  - 文档型话题绑定文件；
  - 用户补充决定后抄进任务，并通知 worker；
  - 不让话题停在 `answered`。
- **worker.md**：参与的话题要保持正文最新；提交前核对用户原话；可以用 `waitFor.discussions` 挂起任务。
- **reviewer.md**：明确违背已记录的用户决定时打回。

## 4. 发现的问题

1. **没有「结论」的结构化出口**：决定散落在正文、回复和任务进展里，worker 和 reviewer 容易漏看（TK-154 的教训）。
2. **补充决定靠 architect 手工同步**：一忘就会违背决定。
3. **话题和任务的关联是隐式的**：从话题里看不到它产生了哪些任务。
4. **没有「作废」状态**：过时的话题只能一直挂着，或者被硬标成 settled。
5. **worker 发起提问的边界不清。**
6. ~~一次性确认淹没设计话题~~：已拆到 **D-98**。
7. **话题和 memory 的边界不清。**

## 5. 改进方向

- **A. 结论区**：正文末尾固定一段 `## 结论`；`settled` 时 app 校验这段不为空，并把结论附到关联的任务上。→ **TK-468**
- **B. 话题 ↔ 任务双向关联**：任务新增 `discussions=[D-n]` 字段。用户在关联话题里回复时，app 自动在未收尾的任务上追加记录，并通知负责人。话题详情和任务详情都显示对方。→ **TK-468**
- **C. 新增 `closed`（作废）状态**：必须填写原因，和 `settled` 区分开。挂起等待它的任务不会自动解除，而是通知 architect。needs-user 超过 7 天提醒 architect。→ **TK-469**
- **D. 提问来源收口**：暂不做。
- ~~E. 话题分级~~：已拆到 **D-98**。

## 结论

- 用户 12-08 决定先做 A、B、C：
  - **TK-468**：结论区 + 话题与任务双向关联，自动同步用户回复与结论并通知负责人；
  - **TK-469**：closed 状态 + needs-user 超时提醒。
- 两个任务可以并行。
- D 暂不做；E 在 D-98 单独话题。
- 问题 5（worker 提问边界）、问题 7（memory 边界）这次不处理。以后需要时，重新打开本话题。

## 话题分级（D-98）

话题列表里大量一次性确认会淹没有长期价值的话题，所以话题分类。类别是派生值，不单独存储，只存标记 `quick` 与 `review`（默认 false）。

### 类别

| 类别 | 条件 | 归档 |
|---|---|---|
| 文档 | 绑定了仓库文件（不看 `quick`） | 定论 20 分钟后（TK-439） |
| 确认 | 未绑定文件且 `quick=true` | 定论**立即**归档 |
| 审查 | `review=true`（D-122，看改动、提意见，见 [quick-change.md](quick-change.md) §3） | 合入（定论）20 分钟后；放弃 / 转为任务（关闭）立即 |
| 讨论 | 其他 | 定论 20 分钟后 |

`closed`（TK-469）照原规则立即归档，Pin 优先于一切。

### 谁标 quick

- `question_to_user` / `discussion_create` 支持 `quick=true`；绑定文件的话题恒为「文档」，`quick` 不生效。
- agent 找用户确认前先看有没有相关话题（`discussion_list`、任务关联的话题），有就在那里 `discussion_reply(status="needs-user", questions=…)` 继续；没有时，**独立、一张表单问完、答完不再追问**才标 `quick=true`，拿不准不标。
- app 自己发起的确认话题一律 quick=true（目前只有「P-n 已完成，是否开始下一阶段？」；D-1 需求讨论、绑定文件的话题、Artifact 迁移来的话题都不是确认）。

### 自动升级（quick → false）

写进事件时间线一条说明（`discussion_replied`），话题本身变回普通「讨论」：

1. agent 在 quick 话题里发出第二条带问题的提问评论；
2. 用户回复了表单答复之外的文字（纯文字回复，或答复后附了「补充：…」）。

绑定文件后按类别规则自然显示为「文档」。

### 界面

- 进行中的话题不分组，「等你回答」仍排最前；条目上显示类别小标签（文档 / 审查 / 确认；普通话题不加标签）。
- 「已归档」区有类别筛选：全部 / 文档 / 讨论 / 审查 / 确认；默认显示「文档 + 讨论 + 审查」，确认收起；选择按项目记在本机。
