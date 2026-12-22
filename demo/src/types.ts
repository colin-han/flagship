/**
 * 演示剧本的格式（D-115）。剧本是纯数据（可 JSON 序列化），构建时内嵌进网页。
 *
 * 剧本 = 若干幕（act）→ 若干步（step）→ 若干拍（beat）。观众按「下一步」前进一步；一步里的多拍自动依次播放。
 * 每一拍描述「看板数据怎么变」（changes）和「界面停在哪」（ui）。第 n 步的画面只由初始状态加上第 1 到第 n 步的变化推算，与怎么走到这一步无关。
 */
import type { FormAnswers, FormQuestion, Phase } from '@flagship/board-core'
import type { Discussion, FlagshipEvent, ProjectConfig, SessionRuntime, Task } from '@shared/types'
import type { MemoryView } from '@shared/ipc'
import type { ResourcePendingCard, ResourceSnapshot } from '@shared/resources'
import type { ChatMessage } from '@shared/setupChat'
import type { SetupDraft, SetupDraftSettings } from '@shared/setupDraft'

export interface DemoScript {
  /** 网页标题 */
  title: string
  /** 开场时间（带时区的 ISO）；界面里的「现在」取当前拍的时间，从不读真实时钟 */
  startAt: string
  /** 界面偏好（本地存储的键值），如左栏分组的折叠状态；每一步都从这里重新开始 */
  prefs?: Record<string, string>
  /** 附图：正文里写 `![说明](attachments/<文件名>)`，这里给出文件名对应的 data URI（图片随网页内嵌，不联网） */
  attachments?: Record<string, string>
  acts: DemoAct[]
}

export interface DemoAct {
  title: string
  /** 「预想」：内容还没有真实发生。整幕期间画面上一直显示标记 */
  imagined?: boolean
  steps: DemoStep[]
}

export interface DemoStep {
  title: string
  /** 旁白，支持 **加粗** */
  narration: string
  /** 倒叙：这一步的第一拍可以早于上一步。控制条的时间前会标「回到」；数据仍在上一步的基础上接着变 */
  flashback?: boolean
  beats: DemoBeat[]
}

export interface DemoBeat {
  /** 这一拍发生的时间（带时区的 ISO）；缺省沿用上一拍 */
  at?: string
  /** 数据变化，按顺序执行 */
  changes?: DemoChange[]
  /** 界面位置：只写要变的字段，其余沿用上一拍 */
  ui?: Partial<DemoUi>
  /** 输入框里正在写、还没发出的文字（打字效果）；只在这一拍有效，下一拍自动清空。text 为空 = 只让光标停在输入框里 */
  typing?: { into: TypingTarget; text: string }
  /** 装载后依次点击的元素（如折叠一张卡片）；只在这一拍有效 */
  click?: DemoTarget[]
  /** 高亮的区域；只在这一拍有效 */
  highlight?: DemoTarget | DemoTarget[]
  /** 滚动到哪里；缺省让第一个高亮区域可见 */
  scrollTo?: DemoTarget
  /** 自动进入下一拍前停留的毫秒数，缺省 900；最后一拍忽略 */
  holdMs?: number
}

/** composer = 主入口输入框；setup = 建项目助手的输入框；detail = 打开着的讨论 / 任务的回复框；form = 选择题表单的补充说明；form-other = 表单里已选中的「其他」（先用 click 选中） */
export type TypingTarget = 'composer' | 'setup' | 'detail' | 'form' | 'form-other'

/** 界面上的一块区域：CSS 选择器；text 给出时取包含这段文字的第一个 */
export type DemoTarget = string | { selector: string; text?: string; block?: 'start' | 'center' | 'end' | 'nearest' }

export interface DemoUi {
  /** empty = 没有打开项目；setup-pick = 新建项目选仓库；setup = 和建项目助手对话；project = 项目界面 */
  view: 'empty' | 'setup-pick' | 'setup' | 'project'
  /** 详情面板打开的对象：D-n / TK-n / P-n / roadmap / memory:<角色>；null = 不打开 */
  detail: string | null
  /** 详情面板钉住（与主入口左右并排） */
  pinned: boolean
}

export type DemoChange =
  /** 打开项目；null = 没有项目 */
  | { op: 'project'; project: ProjectConfig | null }
  /** 改会话的运行状态（会话名单来自项目配置，缺省 offline） */
  | { op: 'session'; role: string; set: Partial<SessionRuntime> }
  /** 某个会话的 memory（整份替换）；修改时间自动填 */
  | { op: 'memory'; role: string; set: Omit<MemoryView, 'version'> }
  /** 本机资源：pending = 等用户批准的独占申请（弹出确认卡，空数组 = 收起），snapshot = 锁的全貌（标题栏徽标、任务里的排队状态） */
  | { op: 'resource'; set: { pending?: ResourcePendingCard[]; snapshot?: ResourceSnapshot } }
  /** 时间线事件；编号与时间自动填。inputSeq 写 -1 表示回应最近一条用户输入 */
  | { op: 'event'; event: Omit<FlagshipEvent, 'seq' | 'ts'> & { ts?: string } }
  /** 新建或修改讨论；topic 是主题正文（markdown） */
  | { op: 'discussion'; id: string; set: Partial<Omit<Discussion, 'id' | 'body' | 'pendingQuestions'>> & { topic?: string } }
  /** 讨论里追加一条。questions = 附选择题表单；answers = 回答最近一张表单（body 作为补充说明） */
  | { op: 'reply'; id: string; author: string; body: string; questions?: FormQuestion[]; answers?: FormAnswers; status?: Discussion['status'] }
  /** 新建或修改任务 / 阶段 */
  | { op: 'task'; id: string; set: Partial<Omit<Task, 'id'>> }
  | { op: 'phase'; id: string; set: Partial<Omit<Phase, 'id'>> }
  /** 建项目助手：仓库路径与助手的忙碌状态 */
  | { op: 'setup'; set: { repo?: string; busy?: boolean; status?: string | null } }
  /** 建项目助手里的一句话 */
  | { op: 'say'; role: ChatMessage['role']; text: string }
  /** 建项目助手右侧预览里的草案 */
  | { op: 'draft'; set: Partial<Omit<SetupDraft, 'settings' | 'rev'>> & { settings?: Partial<SetupDraftSettings> } }
