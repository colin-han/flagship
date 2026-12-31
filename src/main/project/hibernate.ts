import { isBusyStatus } from '../../shared/sessionState'
import type { Phase, SessionRuntime, Task } from '../../shared/types'
import { pendingTasks } from './dispatch'

/** 判断项目当前是否"没活"所需的全部输入（由 main 采集）。 */
export interface HibernateInput {
  now: number
  idleMin: number
  tasks: readonly Task[]
  /** 阶段（TK-182）：属于未来阶段的 todo 不算"可派出"；不传 = 不看阶段 */
  phases?: readonly Pick<Phase, 'id' | 'status'>[]
  sessions: readonly Pick<SessionRuntime, 'name' | 'status'>[]
  /** 有排队中 / 进行中的消息注入（triage 桥与各会话注入队列） */
  pendingInjection: boolean
  /** 各会话终端里用户最近一次键入的时间 */
  lastUserInputAt: (name: string) => number | undefined
  /** 正在被用户"干预"（TK-87）的会话 */
  interventionActive: (name: string) => boolean
  /** 发布 / 自动更新 / 登录流程进行中的说明；没有则为空 */
  busyOperations: readonly string[]
  /** 讨论里"已回答"、等 agent 处理的数量 */
  answeredDiscussions: number
  /** 挂起后还在等 architect 处理的任务号（TK-563） */
  architectWaits?: readonly string[]
  /** 用户最近一次在主入口发消息（user_input）的时间（TK-353）；没有则不传 */
  lastUserMessageAt?: number
}

const OCCUPYING: ReadonlySet<Task['status']> = new Set(['in_progress', 'review', 'rejected'])

/**
 * 阻止休眠的原因列表（空 = 可以进入"空闲计时"）：
 * 有占用中的任务；有当前就能派出的 todo（被 notBefore / 每天时段 / 依赖挡住的不算）；会话忙碌 / 启动中 / 等待应答 / 失败；
 * 有排队的注入；用户最近 idleMin 分钟在终端键入、在主入口发过消息或正在干预；发布 / 更新 / 登录进行中；有已回答、待处理的讨论。
 * 用户发消息要算「有活」（TK-353）：预唤醒的会话启动阶段不算有活，项目若已空闲接近 idleMin，预唤醒的会话一就绪就会被休眠，
 * 刚发出的消息还没来得及转发就丢了；发消息之后空闲计时必须从头开始。
 */
export function hibernateBlockers(i: HibernateInput): string[] {
  const out: string[] = []
  const busyTasks = i.tasks.filter((t) => OCCUPYING.has(t.status))
  if (busyTasks.length > 0) out.push(`有进行中的任务：${busyTasks.map((t) => t.id).join('、')}`)
  const ready = pendingTasks(i.tasks, i.now, i.phases)
  if (ready.length > 0) out.push(`有可派出的 todo：${ready.map((t) => t.id).join('、')}`)
  // 在忙（含等用户答复）或启动失败的会话都阻止休眠
  const active = i.sessions.filter((s) => isBusyStatus(s.status) || s.status === 'failed')
  if (active.length > 0) out.push(`会话未空闲：${active.map((s) => `${s.name}(${s.status})`).join('、')}`)
  if (i.pendingInjection) out.push('有排队中的消息注入')
  const typing = i.sessions.filter((s) => {
    const last = i.lastUserInputAt(s.name)
    return i.interventionActive(s.name) || (last !== undefined && i.now - last < i.idleMin * 60_000)
  })
  if (typing.length > 0) out.push(`用户正在操作：${typing.map((s) => s.name).join('、')}`)
  if (i.lastUserMessageAt !== undefined && i.now - i.lastUserMessageAt < i.idleMin * 60_000) out.push('用户最近发过消息')
  if (i.architectWaits && i.architectWaits.length > 0) out.push(`有挂起任务在等 architect 处理：${i.architectWaits.join('、')}`)
  for (const op of i.busyOperations) out.push(op)
  if (i.answeredDiscussions > 0) out.push(`有 ${i.answeredDiscussions} 个已回答、待处理的讨论`)
  return out
}

