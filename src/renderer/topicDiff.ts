/**
 * 讨论主题的改动标记（TK-570）：当前版本与所选基准的行级差异、写到 markdown 块元素上的标记、对比基准的取值。纯函数。
 */
import { diffRows, type DiffRow } from '@flagship/board-core'
import { diffTexts, inlineDiff, splitLines } from '@shared/review/lineDiff'

export interface TopicChanges {
  /** 当前版本里有改动的行（0 起）：新增，或由某一行旧文修改而来 */
  lines: Map<number, { kind: 'added' } | { kind: 'modified'; old: string }>
  /** 删除：位置 p 表示删在当前版本第 p 行之前（p = 行数表示结尾） */
  dels: Map<number, string[]>
  /** 当前版本的行 */
  text: string[]
}

/** 空行与只有引用符号的行不算内容 */
const blank = (line: string): boolean => /^[>\s]*$/.test(line)
/** 一处改动里超过这么多「旧行 × 新行」就不按相似度找对应行 */
const PAIR_LIMIT = 400
const SIMILAR = 0.35

export function topicChanges(before: string, after: string): TopicChanges {
  const a = splitLines(before).lines
  const b = splitLines(after).lines
  const out: TopicChanges = { lines: new Map(), dels: new Map(), text: b }
  // 末尾有没有换行符不算改动
  for (const block of diffTexts({ lines: a, noEol: false }, { lines: b, noEol: false })) {
    const olds = a.slice(block.aStart, block.aEnd).filter((l) => !blank(l))
    const news = b.slice(block.bStart, block.bEnd).map((text, i) => ({ text, at: block.bStart + i })).filter((l) => !blank(l.text))
    /** 相似行是对应关系的锚点；其余按先后两两配对 */
    const anchors: Array<[number, number]> = []
    if (olds.length * news.length <= PAIR_LIMIT) {
      let i = 0
      news.forEach((line, j) => {
        const k = olds.findIndex((old, n) => n >= i && (inlineDiff(old, line.text)?.similarity ?? 0) >= SIMILAR)
        if (k < 0) return
        anchors.push([k, j])
        i = k + 1
      })
    }
    let i = 0
    let j = 0
    let at = block.bStart
    for (const [ai, aj] of [...anchors, [olds.length, news.length] as [number, number]]) {
      while (j < aj) {
        const line = news[j++] as { text: string; at: number }
        out.lines.set(line.at, i < ai ? { kind: 'modified', old: olds[i++] as string } : { kind: 'added' })
        at = line.at + 1
      }
      if (i < ai) out.dels.set(at, [...(out.dels.get(at) ?? []), ...olds.slice(i, ai)])
      if (aj < news.length) {
        const line = news[j++] as { text: string; at: number }
        out.lines.set(line.at, { kind: 'modified', old: olds[ai] as string })
        at = line.at + 1
      }
      i = ai + 1
    }
  }
  return out
}

/** 一处标记的修改前后对比：按位置列出涉及的行与删除。 */
export function changeRows(changes: TopicChanges, lines: readonly number[], dels: readonly number[]): DiffRow[] {
  const items = [...dels.map((p) => ({ at: p, order: 0 })), ...lines.map((l) => ({ at: l, order: 1 }))].sort((x, y) => x.at - y.at || x.order - y.order)
  return items.flatMap(({ at, order }): DiffRow[] => {
    if (order === 0) return (changes.dels.get(at) ?? []).map((text) => ({ kind: 'del', text }))
    const change = changes.lines.get(at)
    const text = changes.text[at] ?? ''
    if (!change) return []
    return change.kind === 'added' ? [{ kind: 'add', text }] : diffRows(change.old, text)
  })
}

export interface LineMark {
  kind: 'added' | 'modified' | 'deleted'
  /** 弹框里要列出的行与删除位置（同一段连续改动共用） */
  lines: number[]
  dels: number[]
  /** 这一段的第一行（键盘只停在这里） */
  first: boolean
  /** 删除发生在这一行之后（文末） */
  after?: boolean
}

/** 文本主题按行标记：行号（1 起）→ 这一行左侧的标记。连续同类的行算一段。 */
export function lineMarks(changes: TopicChanges): Map<number, LineMark[]> {
  const out = new Map<number, LineMark[]>()
  const push = (line: number, mark: LineMark): void => void out.set(line, [...(out.get(line) ?? []), mark])
  let run: { kind: LineMark['kind']; lines: number[]; next: number } | undefined
  for (const [at, change] of [...changes.lines].sort((x, y) => x[0] - y[0])) {
    const first = !(run && run.kind === change.kind && run.next === at)
    if (first) run = { kind: change.kind, lines: [], next: at }
    const current = run as NonNullable<typeof run>
    current.lines.push(at)
    current.next = at + 1
    push(at + 1, { kind: change.kind, lines: current.lines, dels: [], first })
  }
  for (const at of changes.dels.keys()) {
    const end = at >= changes.text.length
    push(end ? Math.max(1, changes.text.length) : at + 1, { kind: 'deleted', lines: [], dels: [at], first: true, ...(end ? { after: true } : {}) })
  }
  return out
}

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
  position?: { start: { line: number }; end: { line: number } }
}

const UNIT_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'blockquote', 'pre', 'hr'])
const textOf = (n: HastNode): string => (n.type === 'text' ? (n.value ?? '') : (n.children ?? []).map(textOf).join(''))
const classesOf = (n: HastNode | undefined): unknown[] => (Array.isArray(n?.properties?.className) ? (n.properties.className as unknown[]) : [])

/**
 * rehype 插件：把改动写成块元素上的 data 属性（不改结构、不影响排版）。
 * 每一行归属包含它的最内层单位，所以只改父列表项的文字时子项不会被标上。
 */
export function rehypeTopicMarks(changes: TopicChanges) {
  return () => (tree: unknown): void => {
    const units: HastNode[] = []
    const owner: Array<HastNode | undefined> = []
    const walk = (n: HastNode): void => {
      if (n.type === 'element' && UNIT_TAGS.has(n.tagName ?? '') && n.position) {
        units.push(n)
        for (let l = n.position.start.line - 1; l < n.position.end.line; l++) owner[l] = n
      }
      n.children?.forEach(walk)
    }
    walk(tree as HastNode)
    const used = new Set<number>()
    const set = (n: HastNode, key: string, value: string): void => {
      n.properties = { ...n.properties, [key]: value }
    }
    const append = (n: HastNode, key: string, value: number): void => set(n, key, n.properties?.[key] === undefined ? String(value) : `${String(n.properties[key])},${value}`)

    for (const unit of units) {
      const start = (unit.position as NonNullable<HastNode['position']>).start.line - 1
      const end = (unit.position as NonNullable<HastNode['position']>).end.line
      const code = unit.tagName === 'pre' ? unit.children?.find((c) => c.tagName === 'code') : undefined
      if (code && !classesOf(code).includes('language-mermaid')) {
        // 代码块逐行标；围栏代码块的内容从开头围栏的下一行起
        const first = /^[>\s]*(?:[-*+]\s+|\d+[.)]\s+)?(```|~~~)/.test(changes.text[start] ?? '') ? start + 1 : start
        const count = textOf(code).replace(/\n$/, '').split('\n').length
        const entries: string[] = []
        for (let k = 0; k <= count; k++) {
          const line = first + k
          if (changes.dels.has(line) && line >= first) {
            entries.push(`${k}:deleted:${line}`)
            used.add(line)
          }
          const change = k < count ? changes.lines.get(line) : undefined
          if (change) entries.push(`${k}:${change.kind}:${line}`)
        }
        if (entries.length > 0) set(unit, 'dataCodeMarks', entries.join(';'))
        continue
      }
      const own: number[] = []
      for (let l = start; l < end; l++) if (owner[l] === unit && !blank(changes.text[l] ?? '')) own.push(l)
      const changed = own.filter((l) => changes.lines.has(l))
      const inner = [...changes.dels.keys()].filter((p) => p > start && p < end && owner[p - 1] === unit && owner[p] === unit)
      inner.forEach((p) => used.add(p))
      if (changed.length === 0 && inner.length === 0) continue
      const added = inner.length === 0 && changed.length === own.length && changed.every((l) => changes.lines.get(l)?.kind === 'added')
      set(unit, 'dataMarkKind', added ? 'added' : 'modified')
      set(unit, 'dataMarkLines', changed.join(','))
      if (inner.length > 0) set(unit, 'dataMarkDels', inner.join(','))
    }

    for (const p of [...changes.dels.keys()].sort((x, y) => x - y)) {
      if (used.has(p)) continue
      const next = units.find((u) => (u.position as NonNullable<HastNode['position']>).start.line - 1 >= p)
      const target = next ?? units.at(-1)
      if (target) append(target, next ? 'dataDelBefore' : 'dataDelAfter', p)
    }
  }
}

/** 本次运行内用户对某个讨论选过的基准；forVersion = 选择时的主题版本。 */
export interface BaselineChoice {
  baseline: number | 'none'
  forVersion: number
}

/** 当前应对比的版本号；null = 不标记。默认上一个版本；主题有新版本时回到默认，「不比较」保持。 */
export function resolveBaseline(choice: BaselineChoice | undefined, version: number): number | null {
  if (version <= 1 || choice?.baseline === 'none') return null
  return choice && choice.forVersion === version ? (choice.baseline as number) : version - 1
}
