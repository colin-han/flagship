// @flagship/board-core：讨论 / 任务 / 阶段的类型、状态规则与纯函数（D-108 M0）。
// 只放与 Electron、文件系统、会话编排无关的部分；存储经 StoragePort 由宿主实现。
export type { BlockedOn, BoardTask, Discussion, DiscussionStatus, Phase, PhaseStatus, Priority, TaskComment, TaskLevel, TaskStatus, TopicSource } from './types'
export * from './dependencies'
export * from './blocked'
export * from './phases'
export * from './comments'
export * from './discussionKind'
export * from './discussionLinks'
export * from './discussionLog'
export * from './discussionForm'
export * from './discussionQuestions'
export * from './discussionReads'
