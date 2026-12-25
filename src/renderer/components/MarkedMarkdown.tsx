import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { changeRows, type TopicChanges } from '../topicDiff'
import { Markdown } from './Markdown'
import { MarkButton, type MarkKind } from './MarkButton'

interface Mark {
  key: string
  kind: MarkKind
  top: number
  /** 色条高度；删除三角没有高度 */
  height: number
  lines: number[]
  dels: number[]
}

const numbers = (value: string | null): number[] => (value ? value.split(',').map(Number) : [])

/** 按带 data 属性的元素量出各标记的位置（相对 root）。 */
function measure(root: HTMLElement): Mark[] {
  const base = root.getBoundingClientRect().top
  const out: Mark[] = []
  for (const el of root.querySelectorAll<HTMLElement>('[data-mark-kind], [data-del-before], [data-del-after], [data-code-marks]')) {
    const rect = el.getBoundingClientRect()
    const top = rect.top - base
    const kind = el.getAttribute('data-mark-kind') as MarkKind | null
    if (kind) out.push({ key: `m${out.length}`, kind, top, height: rect.height, lines: numbers(el.getAttribute('data-mark-lines')), dels: numbers(el.getAttribute('data-mark-dels')) })
    for (const [attr, at] of [['data-del-before', top], ['data-del-after', top + rect.height]] as const) {
      const dels = numbers(el.getAttribute(attr))
      if (dels.length > 0) out.push({ key: `d${out.length}`, kind: 'deleted', top: at, height: 0, lines: [], dels })
    }
    const code = el.getAttribute('data-code-marks')
    const pre = el.querySelector('pre') ?? el
    if (code) {
      // 代码不折行：内容高度按行数均分（clientHeight 不含横向滚动条）
      const style = getComputedStyle(pre)
      const padTop = parseFloat(style.paddingTop)
      const count = (pre.textContent ?? '').replace(/\n$/, '').split('\n').length
      const lineHeight = (pre.clientHeight - padTop - parseFloat(style.paddingBottom)) / count
      const codeTop = pre.getBoundingClientRect().top - base + padTop
      let run: Mark | undefined
      let next = -1
      for (const entry of code.split(';')) {
        const [offset, entryKind, line] = entry.split(':') as [string, MarkKind, string]
        const k = Number(offset)
        if (entryKind === 'deleted') {
          out.push({ key: `d${out.length}`, kind: 'deleted', top: codeTop + k * lineHeight, height: 0, lines: [], dels: [Number(line)] })
        } else if (run && run.kind === entryKind && next === k) {
          run.height += lineHeight
          run.lines.push(Number(line))
          next = k + 1
        } else {
          run = { key: `c${out.length}`, kind: entryKind, top: codeTop + k * lineHeight, height: lineHeight, lines: [Number(line)], dels: [] }
          next = k + 1
          out.push(run)
        }
      }
    }
  }
  return out
}

/**
 * 带改动标记的 markdown 主题（TK-570）：正文照常渲染，色条和三角叠加在左侧空白里，不占位、不改变换行。
 * jump 变化时滚到第一处标记（讨论记录里的「查看改动」）。
 */
export function MarkedMarkdown({ text, changes, jump = 0 }: { text: string; changes: TopicChanges | undefined; jump?: number }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [marks, setMarks] = useState<Mark[]>([])
  const jumped = useRef(0)
  useLayoutEffect(() => {
    const root = ref.current
    if (!root || !changes) return
    const update = (): void => setMarks(measure(root))
    update()
    if (typeof ResizeObserver === 'undefined') return
    // 图片、mermaid 图异步加载后高度会变
    const observer = new ResizeObserver(update)
    observer.observe(root)
    return () => observer.disconnect()
  }, [text, changes])
  useEffect(() => {
    if (jump === jumped.current || !changes || marks.length === 0) return
    jumped.current = jump
    ref.current?.querySelector('.topic-mark')?.scrollIntoView({ block: 'center' })
  }, [jump, changes, marks])
  return (
    <div ref={ref} className="topic-marked">
      <Markdown changes={changes}>{text}</Markdown>
      {changes
        ? marks.map((m) => <MarkButton key={m.key} kind={m.kind} rows={() => changeRows(changes, m.lines, m.dels)} style={m.height > 0 ? { top: m.top, height: m.height } : { top: m.top }} />)
        : null}
    </div>
  )
}
