import type { FlagshipEvent } from '@shared/types'
import type { MascotPose } from './mascotLogic'

/**
 * 新人引导（P-8 / TK-453，docs/requirements/onboarding.md §3 方案 A）：欢迎页内容、空态说明卡片的文案与「已关闭」记录。
 * 纯逻辑，渲染进程使用；「已看过欢迎页」的标记在主进程（数据目录下的 welcome-seen），这里只管卡片。
 */

/** 可单独关闭的说明卡片。 */
export type CardId = 'start' | 'roadmap'

export interface KvStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

const keyOf = (slug: string): string => `flagship.onboarding.${slug}`

/** 某个项目里用户手动关闭过的卡片；存储不可用 / 内容损坏都当作没关闭过。 */
export function loadDismissed(storage: KvStorage | undefined, slug: string): ReadonlySet<CardId> {
  try {
    const raw = storage?.getItem(keyOf(slug))
    const p: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(p) ? p.filter((x): x is CardId => x === 'start' || x === 'roadmap') : [])
  } catch {
    return new Set()
  }
}

/** 记下关闭（按项目区分）；存储不可用时静默忽略（下次还会显示，不影响使用）。 */
export function saveDismissed(storage: KvStorage | undefined, slug: string, id: CardId): void {
  try {
    const next = new Set(loadDismissed(storage, slug)).add(id)
    storage?.setItem(keyOf(slug), JSON.stringify([...next]))
  } catch {
    /* 存储被禁用 / 已满：忽略 */
  }
}

/** 「开始吧」卡片的示例输入：点击只填入主入口输入框，不发送。 */
export const START_EXAMPLES = ['做一个待办事项应用，支持添加、完成和删除', '先读一下仓库，告诉我它现在能做什么、还缺什么', '把 README 里的安装步骤补完整'] as const

/** Roadmap 为空时「让 architect 帮我规划阶段」预填的内容。 */
export const ROADMAP_PLAN_PROMPT = '请根据项目目标和现有讨论，帮我把工作规划成几个阶段，每个阶段写清目标和完成标准。'

/** 用户已经发过输入（有了第一条真实数据）：「开始吧」卡片自动消失。 */
export const hasUserInput = (events: readonly Pick<FlagshipEvent, 'kind'>[]): boolean => events.some((e) => e.kind === 'user_input')

/** 是否显示「开始吧」卡片：事件已加载、用户还没发过输入、没手动关闭。 */
export const showStartCard = (loaded: boolean, events: readonly Pick<FlagshipEvent, 'kind'>[], dismissed: boolean): boolean => loaded && !hasUserInput(events) && !dismissed

/** 是否显示 Roadmap 空态卡片：没有任何阶段、没手动关闭。 */
export const showRoadmapCard = (phaseCount: number, dismissed: boolean): boolean => phaseCount === 0 && !dismissed

export interface WelcomeStep {
  title: string
  /** 这一步配的海獭船长姿势（TK-668） */
  pose: MascotPose
  /** 每段一句话 */
  lines: readonly string[]
}

/**
 * 首次启动欢迎页的步骤（浓缩自 onboarding.md §3「指导内容」第 1–7 步）。
 * 不提系统通知（D-92：通知默认关闭，欢迎页里不讲）。
 */
export const WELCOME_STEPS: readonly WelcomeStep[] = [
  {
    title: '欢迎使用 Flagship',
    pose: 'wave',
    lines: [
      'Flagship 把一个 git 仓库变成一支 Claude 团队：architect 负责设计，worker 写代码，reviewer 合并代码，triage 负责分诊。你只需要和「主入口」说话，不用盯着终端。',
      '开始之前请确认：已经安装并登录 claude 命令行，并且有一个本地 git 仓库。'
    ]
  },
  {
    title: '创建项目',
    pose: 'point',
    lines: ['点左下角「＋ 新项目」：选择仓库、起个名字，并确认主工作分支（团队的改动都合并到这里；同一个仓库的多个项目可以各用一个）。其余保持默认即可。', '团队会在后台启动，通常要几十秒。']
  },
  {
    title: '说出需求，回答问题',
    pose: 'think',
    lines: [
      '在主入口用大白话描述你想做的事，triage 会交给合适的成员：需求和设计给 architect，看板上的简单操作给 task-manager。',
      'architect 不确定时会在右侧「讨论」里向你提问（红色「等待回答」），点开回答即可。定论之后才会拆成任务，这是你最主要的操作。'
    ]
  },
  {
    title: '看进度，管节奏',
    pose: 'celebrate',
    lines: [
      '右侧「任务」按 待派单 → 执行中 → 待合并 → 待发布 → 已完成 流转。你可以在任务详情里留言，worker 会逐条回复。',
      '用 Roadmap 把相关任务归到「阶段」，当前阶段之外的任务暂不开工。需要你操作的事（回答讨论、批准 Monitor、确认配置修改）会以红色标签和角标提示，其余时间可以放着不管。'
    ]
  }
]
