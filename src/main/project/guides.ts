import { fillPlaceholders, type PromptVars } from './prompts'

// 低频长流程的按需说明（D-83 q2）：resources/prompts/guides/<topic>.md，构建时打进主进程包（与角色模板同一机制）。
const FILES = import.meta.glob('../../../resources/prompts/guides/*.md', { query: '?raw', import: 'default', eager: true })

const topicOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '')

const GUIDES: Record<string, string> = Object.fromEntries(Object.entries(FILES).map(([path, text]) => [topicOf(path), text]))

/** 全部 topic 名（按字母序）。 */
export function guideTopics(): string[] {
  return Object.keys(GUIDES).sort()
}

/** topic 文件首行的一句话说明（去掉可能的 `#` 前缀）。 */
function summaryOf(text: string): string {
  return (text.split('\n')[0] ?? '').replace(/^#+\s*/, '').trim()
}

/** 不传 topic 时的列表：每个 topic 一行「名字 — 首行说明」。 */
export function guideIndex(): string {
  const topics = guideTopics()
  if (topics.length === 0) return '（暂无 guide topic）'
  return ['可用 topic（guide(topic="<名字>") 读取全文）：', ...topics.map((t) => `- ${t} — ${summaryOf(GUIDES[t])}`)].join('\n')
}

/** 读取某个 topic 并按调用者角色做占位符替换；topic 不存在时抛错并列出可用 topic。 */
export function readGuide(topic: string, role: string, vars: PromptVars): string {
  const text = Object.hasOwn(GUIDES, topic) ? GUIDES[topic] : undefined
  if (text === undefined) throw new Error(`没有名为 ${topic} 的 guide topic。${guideIndex()}`)
  return fillPlaceholders(text.trimEnd(), role, vars)
}
