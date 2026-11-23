import type { ConfigTarget, SessionConfig } from './types'
import { parseWorkerRef } from './workerIdentity'

/** 角色名字符集：字母（大小写均可，匹配前转小写）、数字、连字符。 */
const MENTION_RE = /(^|\s)@([a-zA-Z][a-zA-Z0-9-]*)/g

/** @ 解析的额外上下文（TK-149）：watcher / scheduler 名与 architect 会话名。 */
export interface MentionContext {
  /** 未归档的 watcher 名（= 它们的会话角色名） */
  watchers?: readonly string[]
  /** 未归档的 scheduler 名 */
  schedulers?: readonly string[]
  /** architect 的会话名：@ watcher / scheduler 时消息改交它 */
  architect?: string
  /** 本项目的会话配置：用于把 `@W-n`（编号）解析成会话（旧 worker-N 角色名与编号不同，D-56） */
  sessions?: readonly Pick<SessionConfig, 'role' | 'workerId'>[]
}

export interface MentionTargets {
  /** 收件会话名（含因 @ 配置对象而加入的 architect） */
  recipients: string[]
  /** 被 @ 的 watcher / scheduler（不发给它们本身） */
  configTargets: ConfigTarget[]
}

/**
 * 解析文本中的 `@<名字>`：`@` 须在行首或空白之后（`a@b` 这类邮箱样式不算）；按出现顺序去重。
 * - watcher 名 → 配置对象（watcher 的会话不收消息）；
 * - 会话角色名 → 收件会话；
 * - scheduler 名 → 配置对象；
 * 有配置对象且 architect 存在时，architect 加入收件人（没有被单独 @ 也加）。
 */
export function parseMentionTargets(text: string, sessionNames: Readonly<Record<string, string>>, ctx: MentionContext = {}): MentionTargets {
  const recipients: string[] = []
  const configTargets: ConfigTarget[] = []
  const addConfig = (kind: ConfigTarget['kind'], name: string): void => {
    if (!configTargets.some((t) => t.kind === kind && t.name === name)) configTargets.push({ kind, name })
  }
  for (const m of text.matchAll(MENTION_RE)) {
    const token = m[2].toLowerCase()
    const refId = parseWorkerRef(m[2])
    const byRef = refId === undefined || Object.hasOwn(sessionNames, token) ? undefined : ctx.sessions?.find((c) => c.workerId === refId)
    if (byRef && Object.hasOwn(sessionNames, byRef.role)) {
      const name = sessionNames[byRef.role]
      if (!recipients.includes(name)) recipients.push(name)
      continue
    }
    if (ctx.watchers?.includes(token)) addConfig('watcher', token)
    else if (Object.hasOwn(sessionNames, token)) {
      const name = sessionNames[token]
      if (!recipients.includes(name)) recipients.push(name)
    } else if (ctx.schedulers?.includes(token)) addConfig('scheduler', token)
  }
  if (configTargets.length > 0 && ctx.architect !== undefined && !recipients.includes(ctx.architect)) recipients.push(ctx.architect)
  return { recipients, configTargets }
}

/** 只要收件会话（不识别 watcher / scheduler）；兼容旧调用。 */
export function parseMentions(text: string, sessionNames: Readonly<Record<string, string>>): string[] {
  return parseMentionTargets(text, sessionNames).recipients
}
