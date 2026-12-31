import { attachmentSection } from '../../shared/attachments'
import { withReplyPrefix } from '../../shared/reply'
import type { Attachment, ConfigTarget, ReplyTo } from '../../shared/types'
import { PARKED_SEPARATOR } from './taskReview'
import { cleanControl } from './triageBridge'
import { inputPrefix } from '../../shared/messagePrefix'

/** app 直接送达的用户消息（TK-555，lead-slot.md §4）：注入 key、正文格式与「是否已经写进会话」的判断。 */

const KEY_RE = /^input:(\d+)$/
export const inputKey = (seq: number): string => `input:${seq}`
/** key → 用户输入编号；不是用户输入的 key 返回 undefined。 */
export const inputSeqOfKey = (key: string): number | undefined => {
  const m = KEY_RE.exec(key)
  return m ? Number(m[1]) : undefined
}

/**
 * 送给收件人的正文，与 triage 转发的格式一致：首行 `[input #n]`，回复引用另起一行，
 * `用户消息：` 之后是标记（`[调整 Monitor <名>]`）、用户原文与附件小节，原文不改写。
 */
export function directMessage(seq: number, text: string, o: { replyTo?: ReplyTo; attachments?: readonly Attachment[]; configTargets?: readonly ConfigTarget[] } = {}): string {
  const adjust = (o.configTargets ?? []).map((t) => `[调整 ${t.kind === 'monitor' ? 'Monitor' : t.kind} ${t.name}]`).join(' ')
  const body = `用户消息：${adjust ? `${adjust}\n` : ''}${cleanControl(text)}${attachmentSection(o.attachments)}`
  return `${inputPrefix(seq)}\n${withReplyPrefix(body, o.replyTo)}`
}

/**
 * 从排给 triage 的正文里取回发送时加的对象标记（`[关于文件 …，讨论 D-n]` 等）：时间线事件只存了用户原文，
 * 而标记里的行号范围无法从别处还原。原文本来就以它开头时不算。
 */
export function targetMarkOf(queued: string, original: string): string | undefined {
  const m = /^\[input #\d+\][^\n]*\n(?:\[回复 #[^\n]*\n)?(\[关于[^\n]*)\n/.exec(queued)
  return m && !original.startsWith(m[1]) ? m[1] : undefined
}

/**
 * 会话记录（transcript 是 JSONL，换行转义成 `\n`）里是否已有这条输入：app 在「已写出、还没记账」之间退出时据此不再送第二次。
 * 前面带着调研报告一起写出时，它在分隔行之后。
 */
export const transcriptHasInput = (transcript: string, seq: number): boolean => [`"`, `${PARKED_SEPARATOR}\\n`].some((before) => transcript.includes(`${before}[input #${seq}]\\n`))
