/** 「审查」话题的数据（docs/requirements/quick-change.md §3），存在话题自己的数据目录 `discussions/D-n/review/`。 */

export type ReviewGroup = 'code' | 'test'
export type ReviewSide = 'old' | 'new'

/** 一个版本里的一个改动文件。内容整份留存：改动分支删除后旧版仍能看，也能算任意两版之间的差异。 */
export interface ReviewFile {
  path: string
  /** 改名前的路径 */
  oldPath?: string
  change: 'added' | 'modified' | 'deleted' | 'renamed'
  group: ReviewGroup
  /** text 显示逐行差异；image 前后对比（svg 另带文本）；binary 只写「已改动」；large 超过大小上限，只写原因 */
  kind: 'text' | 'image' | 'binary' | 'large'
  /** 文本内容；文件在这一侧不存在时缺省 */
  oldText?: string
  newText?: string
  /** 图片（data URL）；文件在这一侧不存在时缺省 */
  oldImage?: string
  newImage?: string
  /** 内容标识（git 模式 + 对象号）：判断两版之间有没有变化；文件不存在时缺省 */
  oldId?: string
  newId?: string
  /** 补充说明：权限变化、为什么不显示内容 */
  note?: string
  added: number
  removed: number
}

export type ReviewFileInfo = Pick<ReviewFile, 'path' | 'oldPath' | 'change' | 'group' | 'kind' | 'added' | 'removed'>

export interface ReviewCheckRun {
  command: string
  status: 'running' | 'passed' | 'failed'
  output: string
}

export interface ReviewChecks {
  /** 直改检查；缺省或空 = 项目没有设置 */
  direct?: ReviewCheckRun[]
  /** 修改的单元测试；缺省 = 还没运行 */
  tests?: ReviewCheckRun[]
}

export interface ReviewVersion {
  /** 从 1 开始 */
  n: number
  /** 改动分支与目标分支的分叉点 */
  base: string
  head: string
  at: string
  author: string
  /** 这一版改了什么 */
  note: string
  files: ReviewFileInfo[]
  checks: ReviewChecks
}

/** 意见指向的几行（1 起，含首尾），以写意见时的那一版为准。 */
export interface ReviewAnchor {
  version: number
  path: string
  side: ReviewSide
  start: number
  end: number
  /** 当时的那几行代码 */
  code: string[]
}

export interface ReviewThreadEntry {
  author: string
  at: string
  body: string
  action?: 'resolve' | 'reopen'
}

export interface ReviewThread {
  /** C-n，审查内唯一 */
  id: string
  anchor: ReviewAnchor
  resolved: boolean
  /** 第一条是意见本身 */
  entries: ReviewThreadEntry[]
}

/** 没提交的意见：新意见带 anchor；回复 / 重新打开已有意见带 threadId。 */
export interface ReviewDraft {
  id: string
  body: string
  anchor?: ReviewAnchor
  threadId?: string
}

export interface ReviewDrafts {
  overall: string
  items: ReviewDraft[]
}

/** undo 只在合入之后可用，其余只在审查结束之前可用 */
export type ReviewAction = 'merge' | 'convert' | 'abandon' | 'undo'
export const REVIEW_ACTIONS: readonly ReviewAction[] = ['merge', 'convert', 'abandon', 'undo']

/** 用户已点「合入」、还没合入：存盘，app 重启后接着处理。用户再提意见就作废。 */
export interface ReviewApproval {
  /** 用户点合入时看的那一版（合入最新主工作分支后改动没变时，换成新的一版） */
  version: number
  at: string
  /** landing 正在快进；waiting 被挡住，解除后自动重试；syncing app 正在合入最新的主工作分支；updating 自动合入不成，等 Architect 处理 */
  state: 'landing' | 'waiting' | 'syncing' | 'updating'
  /** app 已经自动合入最新主工作分支几次 */
  round?: number
  /** 为什么还没合入 */
  reason?: string
}

export type ReviewOutcome = { kind: 'merged'; version: number; branch: string; commit: string } | { kind: 'converted'; taskId: string } | { kind: 'abandoned' }

export interface ReviewData {
  /** 合入到哪个分支（建审查时项目的主工作分支） */
  targetBranch: string
  /** 改动所在的分支 */
  branch: string
  versions: ReviewVersion[]
  threads: ReviewThread[]
  outcome?: ReviewOutcome
  approval?: ReviewApproval
  /** 用户点过「撤销」；discussion 是反向改动的审查话题（提交审查后才有） */
  undo?: { at: string; discussion?: string }
}

/** 在当前视图里的位置；outdated = 那几行在所看的版本里已经变了。 */
export interface ReviewPlacement {
  /** 文件在当前视图里的路径（可能改过名） */
  path: string
  start?: number
  end?: number
  outdated: boolean
}

export type ReviewMode = 'base' | 'prev'

/** 界面一次取齐的审查内容。 */
export interface ReviewView {
  id: string
  targetBranch: string
  branch: string
  versions: ReviewVersion[]
  outcome?: ReviewOutcome
  approval?: ReviewApproval
  undo?: { at: string; discussion?: string }
  /** 正在看的版本与对比方式（prev = 相对上一版） */
  version: number
  mode: ReviewMode
  files: ReviewFile[]
  threads: Array<ReviewThread & { place: ReviewPlacement }>
  drafts: Array<ReviewDraft & { place?: ReviewPlacement }>
  overallDraft: string
  /** 哪些动作已经接上，可以点 */
  actions: ReviewAction[]
}
