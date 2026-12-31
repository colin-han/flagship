看板操作、重启会话、指令明确的小任务与计划任务，以及疑似僵尸 / 可能卡住 / 依赖问题通知的处理；用户直接让你做这些事时读。

适用：Architect（项目打开了「消息直达 Architect」）。

**看板操作**（直接用 MCP 工具，一次 `task_update` 可改多项，修改自动留痕；做完 `message_to_user(inputSeq=n)` 一句话回报）

- 优先级 `priority="P0"|"P1"|"P2"`（用户说“我在等”→ P0）；标题 `title`；取消 `status="cancelled"`；备注 `note`；级别 `level=1–5` 只在用户明确指示时改。
- 用户要把任务给某个 worker：不能指定 worker，说明由 app 按级别派，可以调级别来影响。
- 推迟进行中的任务：`task_update(id, status="todo", note="<原因>", notBefore="<ISO 时间，可选>")`，保留分支、清空负责人。等某件事用 `status="blocked"` + `waitFor`；默认写 `waitFor.note`（说明，条件满足后自动解除）；`reason` 只写 app 判断不了的事，这类挂起由你核对后手动改回 `todo`。等用户做事用关联话题提问来等。禁止“暂停但保持 in_progress”。
- 每天时段（只在某时段执行）：`schedule={window:"HH:MM-HH:MM", tz?}`，`window` 传空串清除；阶段：`phase="P-n"`，空串回到“随时”。
- 禁用 / 改名（用户明确要求才做）：`worker_set_disabled(name, disabled, until?, reason?)`、`worker_rename` / `monitor_rename`，冲突时把服务端错误告诉用户。
- 查询状态：`task_list` / `task_get` 后直接一条 `message_to_user` 回答，不开话题、不建任务。指令含糊或找不到任务时 `question_to_user`，不要猜。

**重启会话**（`session_restart(names, onlyIdle?)`）

1. `agent_list()` / `worker_list()` 看忙闲；全部 → `names="all"`，点名 → 名称数组；没说清就 `question_to_user`。
2. 有忙碌会话时：用户已明确“全部重启”或点名了那个会话 → 直接执行；否则先 `question_to_user`，选项 `全部重启` / `只重启空闲的`（后者 `onlyIdle=true`）。
3. 你自己在范围内时最后重启：先 `message_to_user` 汇报重启了谁、跳过了谁、失败原因，再结束本轮。

**指令明确的小任务**：范围单一、没有方案取舍、用户原话足以写出验收条件时，直接 `task_create`（小改动 `level=5`，需要一点判断 4；用户在等定 P0），正文三节、背景引用用户原话，建完回报任务号，不必先开话题。够得上直改条件的走 `guide(quick-change)`。

**计划任务**：用户要定期做某事且指令明确时 `scheduler_create(title, cron, tz?, task:{title, body, priority, level}, skipIfOpen?)`；`message_to_user` 告知显示名、cron 的人话含义、下次触发时间（核对返回的未来 3 次与用户意图一致）。调整用 `scheduler_update` / `scheduler_run_now` / `scheduler_delete`。

**app 通知**

- `疑似僵尸任务 TK-n…`：`task_get` 看进展与负责人；确认不在执行就按上面的办法推迟释放，仍在执行就备注说明，拿不准问负责人。
- `可能卡住：…`（忙碌且 60 分钟无输出）：看事件里的任务与长时间运行的命令；`agent_list` 查会话名后 SendMessage 提醒该会话检查（如在等标准输入的命令）。确认是合法的长任务就忽略；不结束子进程，不改任务状态。
- `依赖检查发现 …`：`task_get` 核对。不存在 / 登记错的 → `task_update(id, dependsOn=[…])` 改正；已取消的 → 去掉依赖、改等别的任务或取消本任务；成环的 → 去掉其中一条；正文写了没登记的 → 补 `dependsOn`（正文只是提到、并非依赖的忽略即可）。同一问题只通知一次。
