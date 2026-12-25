import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from '../../src/renderer/components/Markdown'
import { changeRows, resolveBaseline, topicChanges } from '../../src/renderer/topicDiff'

/** 渲染带标记的主题，取出每个带标记元素的 [标签, 属性] */
function marks(before: string, after: string): string[] {
  const html = renderToStaticMarkup(createElement(Markdown, { children: after, changes: topicChanges(before, after) }))
  const out: string[] = []
  for (const m of html.matchAll(/<([a-z0-9]+)\b([^>]*\sdata-(?:mark-kind|del-before|del-after|code-marks)=[^>]*)>([^<]*)/g)) {
    const attrs = m[2] as string
    const get = (name: string): string | undefined => new RegExp(`data-${name}="([^"]*)"`).exec(attrs)?.[1]
    const parts = [m[1] as string]
    if (get('mark-kind')) parts.push(get('mark-kind') as string)
    if (get('del-before')) parts.push('del-before')
    if (get('del-after')) parts.push('del-after')
    if (get('code-marks')) parts.push(`code ${(get('code-marks') as string).split(';').map((c) => c.split(':').slice(0, 2).join(':')).join(',')}`)
    if (m[3]?.trim()) parts.push(m[3].trim())
    out.push(parts.join(' '))
  }
  return out
}

describe('主题改动标记（TK-570）', () => {
  it('内容相同时没有标记', () => {
    expect(marks('# 标题\n\n段落\n\n- a', '# 标题\n\n段落\n\n- a')).toEqual([])
  })

  it('段落与标题：新增、修改、删除', () => {
    expect(marks('# 标题\n\n第一段内容\n\n第三段内容', '# 标题\n\n第一段内容改了\n\n全新的另一段\n\n第三段内容')).toEqual(['p modified 第一段内容改了', 'p added 全新的另一段'])
    expect(marks('甲段\n\n要删掉的\n\n乙段', '甲段\n\n乙段')).toEqual(['p del-before 乙段'])
  })

  it('开头和结尾删除、全部删除', () => {
    expect(marks('开头\n\n保留', '保留')).toEqual(['p del-before 保留'])
    expect(marks('保留\n\n结尾', '保留')).toEqual(['p del-after 保留'])
    expect(marks('全部内容', '（无问题陈述）')).toEqual(['p modified （无问题陈述）'])
    expect(marks('全部内容', '')).toEqual([])
  })

  it('多级列表：只改父项文字时子项不标', () => {
    expect(marks('- 父项\n  - 子项一\n  - 子项二', '- 父项改过\n  - 子项一\n  - 子项二')).toEqual(['li modified 父项改过'])
    expect(marks('- a\n  - b\n- c', '- a\n  - b\n  - 新子项\n- c')).toEqual(['li added 新子项'])
    expect(marks('- a\n- b\n- c', '- a\n- c')).toEqual(['li del-before c'])
  })

  it('表格行', () => {
    const t = (rows: string): string => `| 名 | 值 |\n| - | - |\n${rows}`
    expect(marks(t('| 甲 | 1 |\n| 乙 | 2 |'), t('| 甲 | 100 |\n| 乙 | 2 |\n| 丙 | 3 |'))).toEqual(['tr modified', 'tr added'])
    expect(marks(t('| 甲 | 1 |\n| 乙 | 2 |'), t('| 甲 | 1 |'))).toEqual(['tr del-after'])
  })

  it('引用', () => {
    expect(marks('> 原话\n\n尾', '> 原话改了\n\n尾')).toEqual(['p modified 原话改了'])
  })

  it('代码块逐行标；mermaid 整张标', () => {
    expect(marks('```js\na = 1\nb = 2\nc = 3\n```', '```js\na = 1\nb = 20\nd = 4\nc = 3\n```')).toEqual(['div code 1:modified,2:added'])
    expect(marks('```\nx\ny\nz\n```', '```\nx\nz\n```')).toEqual(['div code 1:deleted'])
    expect(marks('```mermaid\ngraph TD\n  A-->B\n```', '```mermaid\ngraph TD\n  A-->C\n```')).toEqual(['div modified 图渲染中…'])
  })

  it('隐藏标记已由调用方去掉：正文相同就没有标记；空行变化不标', () => {
    expect(marks('一\n\n\n二', '一\n\n二')).toEqual([])
  })

  it('弹框内容：只标出变化的词，删除的行列为删除', () => {
    const c = topicChanges('方案甲可行\n\n要删的', '方案乙可行')
    const rows = changeRows(c, [0], [1])
    expect(rows[0]?.kind).toBe('mod')
    expect(rows[0]?.parts?.filter((p) => p.kind !== 'same').map((p) => `${p.kind}:${p.text}`)).toEqual(['del:甲', 'add:乙'])
    expect(rows.at(-1)).toMatchObject({ kind: 'del', text: '要删的' })
  })

  it('很长且毫不相干的两版退回大块标记，不卡住', () => {
    const lines = (p: string): string => Array.from({ length: 2000 }, (_, i) => `${p} ${i}`).join('\n\n')
    const started = performance.now()
    const c = topicChanges(lines('旧'), lines('新'))
    expect(c.lines.size).toBe(2000)
    expect(performance.now() - started).toBeLessThan(5000)
  })
})

describe('对比基准（TK-570）', () => {
  it('默认上一个版本；只有一个版本时没有', () => {
    expect(resolveBaseline(undefined, 3)).toBe(2)
    expect(resolveBaseline(undefined, 1)).toBeNull()
  })

  it('选择在本版本内有效；新版本回到默认；「不比较」保持', () => {
    expect(resolveBaseline({ baseline: 1, forVersion: 3 }, 3)).toBe(1)
    expect(resolveBaseline({ baseline: 1, forVersion: 3 }, 4)).toBe(3)
    expect(resolveBaseline({ baseline: 'none', forVersion: 3 }, 5)).toBeNull()
  })
})
