// 讨论 / 任务 / 阶段的数据类型（D-108 M0）。宿主专属的字段（如 Flagship 的派单、合并、全量测试、资源锁）由宿主扩展 BoardTask。

/**
 * needs-user 等待回答 / answered 已回答（用户回复后自动进入，待 agent 确认）/ discussing 讨论中 / settled 已定论（有结论）/
 * closed 已关闭（作废：不再讨论、没有结论，必须写原因；D-95，TK-469）
 */
export type DiscussionStatus = 'needs-user' | 'answered' | 'discussing' | 'settled' | 'closed'

/** 讨论当前主题版本的来源（D-74）：来自仓库某次提交 / agent 草稿 / 已入库 */
export type TopicSource =
  /** 来自仓库文件：某次提交改了它（commit 为短提交号；读不到时缺省） */
  | { kind: 'repo'; commit?: string }
  /** agent 写的草稿，还没入库 */
  | { kind: 'draft' }
  /** agent 写的内容，已在定论时入库（commit 为入库提交的短提交号；内容与文件相同、没有产生提交时缺省） */
  | { kind: 'committed'; commit?: string }

export interface Discussion {
  id: string
  title: string
  status: DiscussionStatus
  createdBy: string
  subscribers: string[]
  linkedDocs: string[]
  /** 被 Pin（TK-91）：不进入已归档组，置顶显示；只能由用户通过界面修改 */
  pinned?: boolean
  /** 主题（原问题陈述）当前版本号（TK-131）：没有该字段 = v1（从未被修改）；每次 discussion_update_topic（或别名 discussion_edit_question）加 1，旧版本存入 history */
  questionVersion?: number
  /** 主题格式（D-73）：缺省 = md；html 时主题放在 `discussions/D-n/topic/`，`body` 的主题位置是自动生成的纯文本摘要 */
  topicFormat?: 'md' | 'html' | 'text'
  /** 待回答的题数（D-73，读取时按讨论记录计算，不落盘）：未回答的提问评论里的题目总数 */
  pendingQuestions?: number
  /** 「确认」类标记（D-98）：一次性、一张表单问完、答完不再追问；缺省 = false。类别（文档 / 确认 / 讨论）由绑定文件与它派生；agent 再次提问或用户追加文字时自动变回 false */
  quick?: boolean
  /** 「审查」讨论（D-122）：看改动、谈改动；改动内容、版本与按行意见由宿主另存。不能绑定文件，也不能由会话或用户直接定论（合入后由 app 定论） */
  review?: boolean
  /** 绑定的仓库文件（D-74）：相对仓库根目录；没有这个字段 = 不入库的普通讨论 */
  repoPath?: string
  /** 当前主题是未入库的草稿（D-74）：定论时由 app 写进文件并提交一次 */
  repoDraft?: boolean
  /** 草稿开始时文件的版本（git blob 哈希；带资源的 html 为文件夹内容的哈希）；文件当时不存在为空串。定论时用它判断文件有没有被别人改过 */
  repoBase?: string
  /** app 最近一次看到的文件版本（同上；文件不存在为空串） */
  repoSeen?: string
  /** 上次定论因文件被别人改过而失败时文件的版本：agent 合并后再次更新主题时，repoBase 改为它 */
  repoConflict?: string
  /** 当前主题版本的来源（D-74）：来自仓库某次提交 / agent 草稿 / 已入库 */
  topicSource?: TopicSource
  createdAt: string
  updatedAt: string
  body: string // 问题陈述 + "## 讨论记录" 及其下全部条目
}

export type TaskStatus =
  | 'todo'
  | 'in_progress'
  | 'review'
  | 'rejected'
  | 'blocked' // 挂起（TK-159）：等前置任务 / 待拍板的讨论 / 某件事；不派单、不可认领
  | 'merged'
  | 'released'
  | 'done'
  | 'cancelled'

export type Priority = 'P0' | 'P1' | 'P2'

/** 难度级别（D-40）：1 最难、5 最简单 */
export type TaskLevel = 1 | 2 | 3 | 4 | 5

/** 任务留言（TK-130）。author 为 `user` 或会话名；replyTo 为被回复的留言序号（回复即视为该条已处理）。 */
export interface TaskComment {
  n: number
  /** ISO 时间 */
  at: string
  author: string
  body: string
  replyTo?: number
  /** agent 留言：只是先回一句，还没给结果；被回复的用户留言仍算未处理 */
  ack?: boolean
  /** 用户留言的投递状态文案，如"已送达 flagship-worker-2" / "待认领后送达" */
  delivery?: string
}

/** 挂起（blocked）时等待的讨论与原因；前置任务沿用 dependsOn（TK-159） */
export interface BlockedOn {
  discussions?: string[]
  /** 等待的独占申请 XR-n（TK-509）：授锁时由 app 自动解除挂起；界面按申请的实时状态显示等待原因 */
  resources?: string[]
  /** 还要等的事：app 判断不了的。其他条件满足后不自动开工，通知 Architect 核对（D-150） */
  reason?: string
  /** 只解释为什么等，不算条件：其他条件满足后自动恢复，并记进进展告诉接手的人（D-150） */
  note?: string
  /** 上次请 Architect 核对 reason 的时间 */
  checkedAt?: string
  /** 已写过「已满足」进展记录的条件号（TK-283，防重复） */
  noted?: string[]
}

/** 主工作分支没能自动同步进父任务分支：冲突，或同步后检查没过 */
export interface MainSyncProblem {
  /** 要合进来的主工作分支提交 */
  main: string
  /** 冲突文件；检查没过时没有 */
  files?: string[]
  /** 没过的检查与输出末尾 */
  output?: string
  /** ISO */
  at: string
}

/** 父任务（docs/requirements/subtasks.md）；所处步骤由 mainStepOf 推算 */
export interface MainTaskInfo {
  /** 尝试性：合回主工作分支前必须由用户确认 */
  tentative: boolean
  /** 正在等用户答复的确认讨论 D-n */
  confirm?: string
  /** 用户确认合回；之后又加了子任务则作废 */
  confirmed?: { at: string; discussion: string }
  /** 还没解决的同步问题 */
  sync?: MainSyncProblem
}

/** 任务的通用部分：宿主可以扩展（Flagship 的 Task 在此之上加派单、合并、全量测试、资源锁等字段） */
export interface BoardTask {
  id: string
  title: string
  status: TaskStatus
  priority: Priority
  createdBy: string
  assignee?: string
  /** 难度级别（D-40）：1 最难、5 最简单；存量任务读取时由 complexity / clarity 换算，都没填按 3 */
  level?: TaskLevel
  /** 上一位负责人与释放时间：被释放 / 收回的任务优先派回原负责人 */
  lastAssignee?: string
  unassignedAt?: string
  /** 挂起（blocked）时等待的讨论与原因；前置任务沿用 dependsOn（TK-159） */
  blockedOn?: BlockedOn
  /** 关联的讨论（D-95 B，TK-468）：D-n 列表；用户在这些讨论里的回复与定论结论自动记进进展并通知负责人。挂起等待的讨论（blockedOn.discussions）也算关联 */
  discussions?: string[]
  /** 曾进入过 review（提交过审核）：此后不能直接标为 done */
  reviewed?: boolean
  /** 留言（TK-130）：用户与负责人等的对话，与进展记录分开；存在元数据里，不混进正文 */
  comments?: TaskComment[]
  /** 暂停（释放）原因：进行中的任务被退回 todo 时记录，恢复认领时清除（TK-88） */
  pausedReason?: string
  /** 所属阶段（Roadmap，P-n）：属于 planned 阶段的任务不派单、不可认领（P0 例外）；不指定 = "随时"通道 */
  phase?: string
  /** 用户点「现在就做」放行时任务所属的阶段：与 phase 相同就不再等这个阶段开始 */
  phaseReleased?: string
  /** 任务进入 merged / done 时的 active 阶段（只用于阶段小结统计，不影响调度） */
  doneDuringPhase?: string
  /** 依赖的任务号（TK-127）：全部 merged / released / done 才算满足 */
  dependsOn?: string[]
  /** 暂停任务的最早调度时间（ISO）：在此之前调度不派 */
  notBefore?: string
  /** 所属父任务 TK-n：这是一个子任务，合入父任务的分支而不是主工作分支 */
  parentId?: string
  /** 这是一个父任务：下面可以有子任务 */
  main?: MainTaskInfo
  /** 派单时主工作分支合不进父任务分支：这个子任务要先解决它，再开始开发 */
  syncFix?: MainSyncProblem
  createdAt: string
  updatedAt: string
  body: string
}

/** 阶段（Roadmap，P-n）状态：planned 未来 / active 进行中（同一时间最多一个）/ done 已完成 / archived 已归档 */
export type PhaseStatus = 'planned' | 'active' | 'done' | 'archived'

export interface Phase {
  id: string
  title: string
  status: PhaseStatus
  /** 排序（小的在前） */
  order: number
  /** 目标日期（可选，YYYY-MM-DD） */
  targetDate?: string
  startedAt?: string
  doneAt?: string
  /** 完成后自动进入下一阶段（TK-233）：阶段任务全部结束时核对退出标准，达标即切换，否则仍询问用户；缺省 false */
  autoAdvance?: boolean
  /** 完成检测已通知过用户的时间（ISO）：避免重复提示 */
  completionNotifiedAt?: string
  /** 阶段小结（markdown，阶段完成后写） */
  summary?: string
  createdAt: string
  updatedAt: string
  /** 阶段目标与退出标准（markdown，文件正文） */
  goal: string
}
