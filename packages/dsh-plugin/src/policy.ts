// 提示词段 `flagship:policy`（D-108 M1）。项目任务（task_*）与会话内 team_task_* 的分工留到 M2 再写。

export const POLICY_SECTION = 'flagship:policy'

export const POLICY_TEXT = `## Flagship 讨论（flagship:policy）

当前 workspace 有一个讨论区，用户在右侧栏「讨论」tab 里查看和作答。

- 需要用户决定或确认的事，先用 discussion_list 找相关讨论：有就在那个讨论里继续（discussion_reply，选择题放进 questions），没有再 discussion_create。一次性、一张表单问完、答完不再追问的确认标 quick=true。
- ask_user_question 的提问会自动落进讨论：问题里写了 D-n 就续在那个讨论里，否则续在你最近操作过、还没定论的讨论里，都没有就新建一个「确认」讨论。答案照常送回本会话（超时后用户再答，会作为一条新消息送达）。
- 讨论的主题要保持最新：用户回答后，同一轮里先 discussion_update_topic 更新主题，再做别的事。定论（status="settled"）前主题末尾必须有非空的「## 结论」段；作废用 status="closed" 并写原因。
- 用户在你创建或订阅的讨论里回复时，会作为一条新消息送进本会话。`

export const POLICY_RETIREMENT = 'flagship:policy 不再适用：讨论工具已卸载。'
