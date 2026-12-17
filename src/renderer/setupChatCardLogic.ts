import type { SetupChatLog } from '@shared/setupChat'

/** 卡片标题统计的消息数：只数用户与助手说的话（系统提示、工具调用摘要不算）。 */
export function setupChatCount(log: SetupChatLog): number {
  return log.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length
}

/** 「项目创建对话 · N 条 · <创建时间>」 */
export function setupChatTitle(log: SetupChatLog): string {
  const t = new Date(log.createdAt)
  const when = Number.isNaN(t.getTime()) ? '' : ` · ${t.toLocaleString('zh-CN', { hour12: false })}`
  return `项目创建对话 · ${setupChatCount(log)} 条${when}`
}
