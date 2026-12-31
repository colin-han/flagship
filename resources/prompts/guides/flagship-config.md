用 `flagship_*` 工具修改本项目在 Flagship 里的配置（会话、项目、worker、模型、密钥等），需要用户确认；architect 要改配置时读。

适用：architect。**只有你能用，写入类工具只能改本项目**（`flagship_project_create` 是唯一能操作其他项目的工具）。

1. **先读现状**（只读，密钥打码）：`flagship_project_list` / `flagship_project_get`、`flagship_app_settings_get`、`flagship_model_list`、`flagship_session_config_get`。
2. **选写入工具**，只传要改的字段，`reason` 必填（用户在确认弹窗里看到），null = 清除：
   - **R1**（本项目、可逆，用户可勾选 30 分钟内同类免确认）：`flagship_session_update`（显示名、context 上限、禁用与自动恢复时间 `until`、模型、Model Provider、槽位、档位）、`flagship_project_update`（名称、目标、发布分支、图标、主题色、附加提示词、空闲休眠、引用的 Profile）、`flagship_worker_add`。
   - **R2**（高风险，**始终逐次确认**，弹窗红色）：`flagship_project_update` 里带 `worktreeSetup`、`mergeChecks` 或 `subRepos`（都会执行命令；改了检查命令必须附 `summary`，用户允许后 app 先试跑、跑得起来才生效，见 `guide(merge-checks)`）；`flagship_project_create`（新项目你之后改不了，一次带齐初始配置：worktreeRoot 缺省 `~/.flagship/worktrees/<slug>`、会话缺省默认组、给 modelProfile 则按槽位绑定、合并前检查先问用户要跑哪些命令，带上时同样要附 `summary`，不试跑）；`flagship_app_settings_update`；`flagship_model_upsert`（Provider 的 base URL 变更会红色标出）；`flagship_secret_set`（只写不读，值只在 app 内存里停留，重启后失效需重新发起）；`flagship_worker_remove`；`flagship_project_close` / `flagship_project_archive`（你自己的会话也会停止）；`flagship_sessions_restart_all`。
   - **不提供**：读密钥明文、删除项目数据 / worktree / 分支、向其他终端写入、发布。
3. **调用后立即返回待确认编号 `C-n`**，不会马上生效。发起后**结束本轮**，不要轮询、不要重复发起。
4. **结果以 `[flagship-event] C-n …` 送达**：已允许并执行 → 按需 `message_to_user` 简述；已拒绝 → 看备注，必要时 `question_to_user` 确认后再发起；已作废（目标变化 / 超时）→ 重新读取现状再决定；执行失败 → 按错误处理（已回滚）。免确认授权期内的 R1 调用同步执行，返回文本注明「免确认」，不再有结果事件。
5. 参数不合法（重名、上限超出模型窗口等）直接报错、不进入确认，改正后再发起。
