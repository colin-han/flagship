reviewer 的合并临时分支与快进细节：主工作分支已前进、快进暂缓、丢弃合并临时分支、恢复工作时的遗留（TK-514）。

「主工作目录」指检出 `{{mainBranch}}` 的目录（不一定等于项目配置的仓库目录 `repoPath`——仓库目录检出的可能是别的分支）；app 快进 `{{mainBranch}}` 就是在它里面执行。

reviewer 在自己的 worktree 里合并（worktree 检出的内部占位分支 `<项目 slug>/reviewer` 或 detached 都正常，`git branch --show-current` 不是 `{{mainBranch}}` 是新流程的常态，不是「不能合并」的理由；也不需要为此调 `merge_defer`——新流程下合并前不需要主工作目录处于任何状态）：每个任务从 `{{mainBranch}}` 最新提交切出合并临时分支 `review/TK-n-<时间戳>`，`git merge --no-ff --no-commit` → 检查 → `git commit --no-edit`，然后 `merge_result(merged=true, commit=$(git rev-parse HEAD))`。`{{mainBranch}}` 只由 app 快进，主工作目录（检出 `{{mainBranch}}` 的目录）全程不被 reviewer 改动。

## merge_result 带 commit 之后

app 持文档锁检查 `{{mainBranch}}` 是否是该提交的祖先：

- **是**：在主工作目录 `git merge --ff-only <commit>`，记录合并提交、通知负责人，删除已合入的合并临时分支，把你的 worktree 切回 detached。返回「已合并」。
- **验证期间 `{{mainBranch}}` 前进了**（别的合并、`docs(discussion): D-n …` 文档入库都属正常）：报错「主工作分支已前进，请在合并临时分支上合入最新主工作分支后重新验证」，并列出 `{{mainBranch}}` 新增改动的文件。处理：
  1. 在同一个合并临时分支上 `git merge --no-edit {{mainBranch}}`；冲突就 `git merge --abort`、丢弃合并临时分支、按 `reason="conflict"` 打回。
  2. 按这次新增的改动**分档**重跑检查（`git diff --name-only <上次验证的 HEAD> HEAD`；只多了文档 / 提示词就只跑文档档），失败按检查失败打回。
  3. 通过后用新的 HEAD 再 `merge_result(merged=true, commit=…)`。
- **快进暂缓**：发布同步中（`flagship-release.lock`）、文档写入中（`flagship-artifact.lock`）、主工作目录有未提交改动挡住 `--ff-only` 时，app 记为合并暂缓并在任务进展里写「验证通过，主工作分支快进暂缓」。**不用再调用 merge_result**：原因解除后 app 自动快进、记录合并并通知负责人；若那时 `{{mainBranch}}` 已前进，会注入「TK-n 暂缓的快进没有完成：主工作分支已前进…」，按上面处理。主工作目录不干净超过 30 分钟 app 会通知 Architect。暂缓期间合并临时分支留着，你可以照常处理下一个任务。

## 丢弃合并临时分支

不合并的结果（冲突、检查失败、违背用户决定、钩子拦下、其他）都要丢弃：`git merge --abort`（有合并在进行时），确认 `git status --porcelain` 为空（被 `.gitignore` 忽略的生成文件不算），`git switch --detach {{mainBranch}}`，`git branch -D review/TK-n-…`。合并临时分支只在本地，绝不推送。

## 恢复工作时

- worktree 有 `MERGE_HEAD`：`git merge --abort` 并确认干净。
- 停在某个合并临时分支上：该任务进展记录里有「快进暂缓」就保留分支、`git switch --detach {{mainBranch}}`；否则丢弃它（重新处理时切新的）。
- app 启动时会自动删除已合入 `{{mainBranch}}`、或任务已不在 review 的遗留合并临时分支。
