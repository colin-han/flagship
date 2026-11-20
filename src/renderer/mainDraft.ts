import type { MentionObject } from '@shared/mentionObject'
import { objectKindOf } from '@shared/mentionObject'

/** 主入口输入框草稿（TK-68）：文本、光标、待发送的图片（路径与编号）。按项目区分，切换页面 / 重启后恢复。 */

export interface DraftImage {
  n: number
  path: string
  mime: string
  /** 缩略图地址：粘贴时是 blob URL；从 localStorage 恢复后是读回的 data URL（空串 = 还没加载） */
  url: string
}

/** 正在回复的消息（TK-147）：引用条显示用的快照；kind / ref 用来判断回复提问卡片（走讨论回复）。 */
export interface DraftReply {
  seq: number
  actor: string
  ts?: string
  excerpt: string
  kind: string
  /** 提问卡片对应的讨论 id */
  ref?: string
}

export interface MainDraft {
  text: string
  caret: number
  images: DraftImage[]
  /** 本条消息内已发出的最大图片编号（只增不减） */
  issued: number
  /** 引用的消息；随草稿一起持久化，发送后清除 */
  reply?: DraftReply
  /** @ 选中的目标对象（TK-230）：发送时直接投递到该讨论 / 任务 / 阶段；随草稿持久化 */
  target?: MentionObject
}

export const EMPTY_MAIN_DRAFT: MainDraft = { text: '', caret: 0, images: [], issued: 0 }

export const mainDraftKey = (slug: string): string => `flagship.draft.main.${slug}`

/** 持久化防抖时间。 */
export const PERSIST_DEBOUNCE_MS = 500

/** 空草稿：没有文字（忽略空白）也没有图片。 */
export const isEmptyDraft = (d: MainDraft | undefined): boolean => d === undefined || (d.text.trim() === '' && d.images.length === 0 && d.reply === undefined && d.target === undefined)

interface DraftStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** 序列化：只存路径与编号（缩略图地址是运行时的，不存）。 */
export function serializeDraft(d: MainDraft): string {
  return JSON.stringify({ text: d.text, caret: d.caret, issued: d.issued, ...(d.reply ? { reply: d.reply } : {}), ...(d.target ? { target: d.target } : {}), images: d.images.map(({ n, path, mime }) => ({ n, path, mime })) })
}

function parseTarget(v: unknown): MentionObject | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const t = v as Record<string, unknown>
  if (typeof t['id'] !== 'string' || typeof t['title'] !== 'string' || typeof t['kind'] !== 'string') return undefined
  const kind = objectKindOf(t['id'])
  return kind !== undefined && kind === t['kind'] ? { kind, id: t['id'], title: t['title'] } : undefined
}

function parseReply(v: unknown): DraftReply | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const r = v as Record<string, unknown>
  if (typeof r['seq'] !== 'number' || !Number.isInteger(r['seq']) || r['seq'] < 1 || typeof r['actor'] !== 'string' || typeof r['excerpt'] !== 'string' || typeof r['kind'] !== 'string') return undefined
  return { seq: r['seq'], actor: r['actor'], excerpt: r['excerpt'], kind: r['kind'], ...(typeof r['ts'] === 'string' ? { ts: r['ts'] } : {}), ...(typeof r['ref'] === 'string' ? { ref: r['ref'] } : {}) }
}

/** 解析持久化内容；格式不对（损坏 / 旧版本）返回 null。恢复出的图片 url 为空串，等待加载。 */
export function parseDraft(raw: string | null): MainDraft | null {
  if (raw === null) return null
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  if (typeof o['text'] !== 'string') return null
  const images: DraftImage[] = []
  if (Array.isArray(o['images'])) {
    for (const i of o['images']) {
      if (typeof i !== 'object' || i === null) continue
      const { n, path, mime } = i as Record<string, unknown>
      if (typeof n === 'number' && Number.isInteger(n) && n >= 1 && typeof path === 'string' && path !== '' && typeof mime === 'string') images.push({ n, path, mime, url: '' })
    }
  }
  const caret = typeof o['caret'] === 'number' && Number.isFinite(o['caret']) && o['caret'] >= 0 ? Math.min(o['caret'], o['text'].length) : o['text'].length
  const issued = typeof o['issued'] === 'number' && Number.isInteger(o['issued']) && o['issued'] >= 0 ? o['issued'] : images.reduce((m, i) => Math.max(m, i.n), 0)
  const reply = parseReply(o['reply'])
  const target = parseTarget(o['target'])
  return { text: o['text'], caret, images, issued: Math.max(issued, images.reduce((m, i) => Math.max(m, i.n), 0)), ...(reply ? { reply } : {}), ...(target ? { target } : {}) }
}

/** 写入 storage：空草稿删除该键；存储不可用（抛错）时静默忽略。 */
export function persistDraft(storage: DraftStorage, slug: string, d: MainDraft | undefined): void {
  try {
    if (isEmptyDraft(d) || d === undefined) storage.removeItem(mainDraftKey(slug))
    else storage.setItem(mainDraftKey(slug), serializeDraft(d))
  } catch {
    /* localStorage 不可用：草稿只在本次运行内保留 */
  }
}

export function loadDraft(storage: DraftStorage, slug: string): MainDraft | null {
  try {
    const d = parseDraft(storage.getItem(mainDraftKey(slug)))
    return d && !isEmptyDraft(d) ? d : null
  } catch {
    return null
  }
}

/** 主入口草稿登记在 restartBlockers 里使用的键前缀（有未发送内容就阻塞更新重启，即使当前不在主入口页面）。 */
export const MAIN_DRAFT_BLOCKER_PREFIX = 'main-draft:'

/** 按各项目的主入口草稿重算 restartBlockers 里的草稿登记，其余登记不变；无变化返回原 Set。 */
export function withMainDraftBlockers(blockers: ReadonlySet<string>, drafts: Readonly<Record<string, MainDraft>>): ReadonlySet<string> {
  const next = new Set([...blockers].filter((k) => !k.startsWith(MAIN_DRAFT_BLOCKER_PREFIX)))
  for (const [slug, d] of Object.entries(drafts)) if (!isEmptyDraft(d)) next.add(MAIN_DRAFT_BLOCKER_PREFIX + slug)
  const same = next.size === blockers.size && [...next].every((k) => blockers.has(k))
  return same ? blockers : next
}

/**
 * 恢复后的附件检查：文件已不存在的图片移除（连同文本里的占位符）；返回清理后的草稿与被移除的编号。
 * exists 由调用方异步探测后给出每个编号是否存在。
 */
export function dropMissingImages(d: MainDraft, exists: ReadonlyMap<number, boolean>, removePlaceholder: (text: string, n: number) => string): { draft: MainDraft; removed: number[] } {
  const removed = d.images.filter((i) => exists.get(i.n) === false).map((i) => i.n)
  if (removed.length === 0) return { draft: d, removed }
  let text = d.text
  for (const n of removed) text = removePlaceholder(text, n)
  return { draft: { ...d, text, images: d.images.filter((i) => !removed.includes(i.n)) }, removed }
}
