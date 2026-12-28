import type { RoleSwitchKey } from '../../shared/roleSwitches'
import { applySwitchSections, fillPlaceholders, type PromptVars } from './prompts'

// 低频长流程的按需说明（D-83 q2）：resources/prompts/guides/<topic>.md，构建时打进主进程包（与角色模板同一机制）。
const FILES = import.meta.glob('../../../resources/prompts/guides/*.md', { query: '?raw', import: 'default', eager: true })

const topicOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '')

const GUIDES: Record<string, string> = Object.fromEntries(Object.entries(FILES).map(([path, text]) => [topicOf(path), text]))

/** 只在某个项目开关打开（on）或关闭时才有的 topic（TK-555 / TK-557）。 */
const SWITCH_TOPICS: Readonly<Record<string, { key: RoleSwitchKey; on: boolean }>> = { board: { key: 'directToArchitect', on: true }, 'review-landing': { key: 'appMerge', on: false }, subtasks: { key: 'appMerge', on: true }, research: { key: 'research', on: true } }

type SwitchVars = Pick<PromptVars, 'switches'>

/** 全部 topic 名（按字母序）；依赖项目开关的只在开关打开时列出。 */
export function guideTopics(vars: SwitchVars = {}): string[] {
  return Object.keys(GUIDES)
    .filter((t) => !Object.hasOwn(SWITCH_TOPICS, t) || (vars.switches?.includes(SWITCH_TOPICS[t].key) ?? false) === SWITCH_TOPICS[t].on)
    .sort()
}

/** topic 文件首行的一句话说明（去掉可能的 `#` 前缀）。 */
function summaryOf(text: string): string {
  return (text.split('\n')[0] ?? '').replace(/^#+\s*/, '').trim()
}

/** 不传 topic 时的列表：每个 topic 一行「名字 — 首行说明」。 */
export function guideIndex(vars: SwitchVars = {}): string {
  const topics = guideTopics(vars)
  if (topics.length === 0) return '（暂无 guide topic）'
  return ['可用 topic（guide(topic="<名字>") 读取全文）：', ...topics.map((t) => `- ${t} — ${summaryOf(applySwitchSections(GUIDES[t], vars.switches))}`)].join('\n')
}

/** 读取某个 topic 并按调用者角色做占位符替换；topic 不存在时抛错并列出可用 topic。 */
export function readGuide(topic: string, role: string, vars: PromptVars): string {
  const text = guideTopics(vars).includes(topic) ? GUIDES[topic] : undefined
  if (text === undefined) throw new Error(`没有名为 ${topic} 的 guide topic。${guideIndex(vars)}`)
  return fillPlaceholders(applySwitchSections(text, vars.switches).trimEnd(), role, vars)
}
