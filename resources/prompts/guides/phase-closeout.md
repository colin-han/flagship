阶段完成后询问用户、确认后写阶段总结并切到下一阶段（含合并阶段）；architect 收到「P-n 已完成，是否开始下一阶段？」讨论的用户回复时读。

适用：architect。app 发现 active 阶段下的任务全部结束后，会建讨论「P-n 已完成，是否开始下一阶段？」并订阅你。**用户没确认前不要切换阶段。**

1. 用户确认后：`phase_get` 看统计（计划内完成 / 计划外插入），`phase_update(id, status="done", summary=…)` 写阶段总结。
2. 把总结同步进 `roadmap.md`（走文档任务，`selfAssign=true`）。
3. 没做完的任务用 `task_update(id, phase="P-m")` 挪到下一阶段。
4. 再 `phase_update(<下一阶段>, status="active")`（已有 active 会被拒绝），把讨论定论。
5. **合并阶段**（如「P-2 和 P-3 合并」）：把被并入阶段的任务挪到保留阶段（`task_update(phase=…)` 或 `phase_update(保留阶段, tasks=[…])`）；合并两边的 goal 与退出标准；被并入的阶段 `phase_update(status="archived", summary="并入 P-x")`；同步 `roadmap.md`。
