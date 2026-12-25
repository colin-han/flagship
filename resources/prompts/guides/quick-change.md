小改动直改：自己改完请用户审查，用户点「合入」就进 `{{mainBranch}}`，不建任务；architect 收到小改动需求时读。

适用：architect。**只有你能用；合入只能由用户在审查讨论里点按钮，你没有合入工具**。用户在回复里写“可以”不算同意合入，请用户点按钮。

1. **先判断**：功能代码增删合计少于 50 行、不超过 3 个文件（单元测试和锁文件不计，文档和配置都算），就默认走直改；用户说“建任务”就建任务。**不适用**，照常建任务：改数据结构或数据迁移、发布脚本、依赖升级、需要 e2e 才能验证的界面行为。
2. **发起**：先确认你的 worktree 没有未提交的内容，再 `quick_change_start(title)`，得到讨论编号 `D-n` 和分支名，`git switch <分支>`。
3. **修改并提交**：提交说明里写上 `D-n`（代替任务号）。仓库的提交钩子照常生效，不绕过。
4. **提交审查**：`quick_change_submit(id, body="改了什么、为什么改", inputSeq=…)`，然后结束本轮。app 统计规模、运行项目设置里的直改检查；改了或新增了单元测试时一定运行它们。项目没有设置单元测试命令时，传 `testCommand`（如 `vitest run {files}`，`{files}` 不加引号），由 app 执行。检查期间不要改动这个工作区。
5. **看结果**（以 `[flagship-event] 直改 D-n：…` 通知）：
   - 没有通过：修好、提交，再 `quick_change_submit`；修不好就告诉用户，改为建任务。
   - 超过上限：app 已转为任务，改动在任务分支上；用 `task_get` 核对正文、级别和优先级，不合适就 `task_update`，再用 `message_to_user` 告诉用户。
   - 审查已开：等用户，期间可以 `git switch` 到别的分支做别的事；可以同时有多个直改。
6. **用户提意见**：切回那个分支改好、提交，`quick_change_submit(id, note="这一版改了什么")`，再用 `review_comment_reply` 逐条回复，处理完的标 `resolved=true`。
7. **`{{mainBranch}}` 前进了**（用户已点「合入」）：在直改分支上 `git merge {{mainBranch}}`，有冲突就解决，再 `quick_change_submit(id, note=…)`。改动没变由 app 自动合入，变了会请用户再看。
8. **用户点了「撤销」**：按通知 `quick_change_start(title="撤销：…", undoOf="D-n")`，在新分支上 `git revert` 列出的提交，提交说明写上新编号，再提交审查。
9. **会话恢复后**：`quick_change_list()` 看没结束的直改，接着做。
