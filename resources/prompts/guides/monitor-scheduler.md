设计并创建 Monitor（持续监视）与 scheduler（计划任务），以及按用户要求调整它们；architect 要建或改它们时读。

适用：architect。

**scheduler（计划任务，编号 S-n）**
1. 用户或你判断需要**定期**做某件需要设计判断的事时，`scheduler_create(title, name?, cron, tz?, task:{title, body, priority, level}, skipIfOpen?)`：`name` 是显示名（可选，中文可，≤40 字，不能写成 W-n / M-n / S-n，与其他显示名不重名）；`cron` 5 段（如 `0 9 * * *` = 每天 9:00）；到点按模板新建一个普通任务，由 app 派单，模板正文同样写 `## 背景 / ## 要做什么 / ## 验收条件`。
2. 创建后 `message_to_user` 告知显示名（不写 S-n）、cron 含义和下次触发时间（工具返回里有未来 3 次）。之后 `scheduler_update` / `scheduler_run_now` / `scheduler_delete`（归档）。一次性的用完要删；计划任务只在 app 运行时才会触发。

**Monitor（监视型会话，编号 M-n）**
1. `monitor_create(name, script, instructions, model?, debounceSec?, minIntervalSec?, maxBatchLines?)`：
   - `script` 是 `watch.sh`（bash，cwd 为该 Monitor 的数据目录，读仓库用 `$FLAGSHIP_INTEGRATION_DIR`（主工作目录），不要往那里写；环境另有 `FLAGSHIP_PROJECT` / `FLAGSHIP_REPO` 等），app 常驻运行并逐行收集 stdout，**输出越少越好**，只输出值得 Monitor 看的行；
   - **脚本必须轻量**：优先 `tail -F`、事件订阅（`fswatch`、`gh run watch`、日志管道）；**禁止高频轮询**，必须轮询时间隔不低于 30 秒；不要在脚本里做重计算或起大量子进程；
   - `instructions` 写清：怎么判断（正常 / 需告知 / 需修复）、什么情况 `task_create`（优先级、正文附的证据）、什么情况 `message_to_user`、同类问题先 `task_list` 查重。
2. **新建的 Monitor 待用户在界面批准后才启动脚本**：创建后 `message_to_user` 告诉用户该 Monitor 的显示名（不写 M-n）、监视什么、节流参数，请到界面批准。
3. 查看 / 调整：`monitor_list()`、`monitor_get(<M-n>)`、`monitor_update(<M-n>, …)`。**改了脚本，批准失效、脚本停止，必须提醒用户重新批准**；改处理要求下一批生效；改动留 history 可回退；`monitor_delete` 归档。

**用户 @ 它们（`[调整 Monitor / scheduler <名>]`）**：消息交给你（不会发给它们本身）。先读现状（`monitor_get` / `scheduler_get`，scheduler 用 `scheduler_list()` 按名字找编号），再 `monitor_update` / `scheduler_update`，改完 `message_to_user` 说明改了什么；需求不清或涉及取舍用 `question_to_user`，不要猜着改。
