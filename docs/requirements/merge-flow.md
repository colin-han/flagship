# 合并流程的 app 通知（D-81 q5，TK-422）

## 背景
以前 `merge_request` 之后要 worker 自己 SendMessage reviewer，`merge_result` 之后要 reviewer 自己 SendMessage 负责人：app 只唤醒 reviewer、不投递消息，巡检多次报「reviewer 可能没收到合并请求」。reviewer 遇到发布锁 / 文档锁 / 集成目录不干净会暂缓合并，锁释放后没人唤醒它，项目因此停过很久。现在三件事都由 app 做。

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
- 被打回：`TK-n《标题》合并被打回（原因 conflict / checks_failed / other；冲突文件；说明；checkOutput 末尾 600 字符）`，完整内容在 `task_get`。

负责人取任务的 `assignee`（合并后仍保留），缺失时用 `lastAssignee`。architect 自己执行的任务（`selfAssign`，TK-418）负责人就是 architect，结果自然发给 architect。key 带触发事件序号，每次结果各发一条。

### 暂缓与自动唤醒
reviewer 暂缓合并时调用 `merge_defer(taskId, reason, detail?)`（仅 reviewer，任务必须处于 `review`），任务保持 `review`，并在任务进展里追加「合并暂缓：…」。`reason`：

| reason | 含义 | 解除条件 |
|---|---|---|
| `release_lock` | 集成目录 git common dir 下有 `flagship-release.lock`（发布同步中） | 锁文件消失 |
| `artifact_lock` | 有 `flagship-artifact.lock`（app 正在写文档） | 锁文件消失 |
| `dirty` | 集成目录有未提交改动 / 不在主工作分支 / 正在合并（MERGE_HEAD） | 三者都恢复正常 |

app（`MergeDeferTracker`，每个项目一个，每 15 秒检查）记下暂缓，条件解除后向 reviewer 注入 `[flagship-event] 合并暂缓的原因已解除，可以继续合并：TK-a、TK-b …`（同一轮解除的合成一条，休眠则先唤醒）。暂缓记录只在内存里：app 重启后 reviewer 被唤醒时会从 `task_list` 重新处理 `review` 任务；任务已离开 `review` 的记录自动丢弃。

集成目录不干净（`dirty`）连续超过 **30 分钟**，app 通知 architect（只通知一次，目录恢复后重新计时）。

### 压力段

合并只跑轻量段；标记了 `stressCheck` 的任务合并后进入待跑清单，没有待合并请求时 app 通知 reviewer 在主工作分支顶端补跑（`stress_run`），失败自动建修复任务、不打回。详见 [merge-checks.md §6](merge-checks.md)。

## 代码
- `src/main/project/mergeNotice.ts`：文案、`notifyMergeEvent`、`MergeDeferTracker`；
- `src/main/controller/projectLifecycle.ts`：事件监听里调用 `notifyMergeEvent`，激活 / 停用时启停 tracker；
- `src/main/mcp/tools.ts`：`merge_defer` 工具；
- 提示词里「merge_request 后 SendMessage reviewer」「merge_result 后 SendMessage 负责人」「暂缓后 SendMessage 负责人」的样板话由 TK-420 与 reviewer 改版任务删除，本任务不改 `resources/prompts/`。
