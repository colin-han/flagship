import { describe, expect, it } from 'vitest'
import { countChanges } from '../../src/shared/review/lineDiff'
import type { ReviewAnchor, ReviewDraft, ReviewFile, ReviewThread, ReviewVersion, ReviewView } from '../../src/shared/review/types'
import { directCheckView, linePieces, loadReviewLayout, mergeDrafts, mergeWarning, saveReviewLayout, shownInline, submittableDrafts, testCheckView } from '../../src/renderer/reviewLogic'
import { discussionStatusLabel } from '../../src/renderer/components/labels'

const anchor: ReviewAnchor = { version: 2, path: 'src/a.ts', side: 'new', start: 3, end: 4, code: ['x', 'y'] }
const thread = (id: string, resolved: boolean): ReviewThread => ({ id, anchor, resolved, entries: [] })

describe('一行代码的显示片段', () => {
  it('着色与行内改动叠加，拼回等于原文', () => {
    const tokens = [{ text: 'return', cls: ['hljs-keyword'] }, { text: ' foo + bar' }]
    const p = linePieces('return foo + bar', tokens, [[3, 10]])
    expect(p.map((x) => x.text).join('')).toBe('return foo + bar')
    expect(p.map((x) => [x.text, x.cls?.[0], x.mark])).toEqual([
      ['ret', 'hljs-keyword', false],
      ['urn', 'hljs-keyword', true],
      [' foo', undefined, true],
      [' + bar', undefined, false]
    ])
  })
  it('着色结果与这一行对不上时按纯文本', () => {
    expect(linePieces('<b>x</b>', [{ text: '别的' }])).toEqual([{ text: '<b>x</b>', mark: false }])
  })
})

describe('布局记忆', () => {
  it('默认上下合并；选过左右对比就记住；存储不可用不报错', () => {
    const m = new Map<string, string>()
    const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }
    expect(loadReviewLayout(storage)).toBe('unified')
    saveReviewLayout(storage, 'split')
    expect(loadReviewLayout(storage)).toBe('split')
    const broken = { getItem: (): never => { throw new Error('x') }, setItem: (): never => { throw new Error('x') } }
    expect(loadReviewLayout(broken)).toBe('unified')
    expect(() => saveReviewLayout(broken, 'split')).not.toThrow()
  })
})

describe('意见与草稿', () => {
  const files = [{ path: 'src/a.ts', oldText: 'a', newText: 'b' }] as ReviewFile[]
  it('针对旧版、文件不在视图里、相对上一版时的改动前一侧：不在代码行下显示', () => {
    const place = { path: 'src/a.ts', start: 1, end: 1, outdated: false }
    expect(shownInline('new', place, files, 'base')).toBe(true)
    expect(shownInline('old', place, files, 'base')).toBe(true)
    expect(shownInline('old', place, files, 'prev')).toBe(false)
    expect(shownInline('new', { ...place, outdated: true }, files, 'base')).toBe(false)
    expect(shownInline('new', { ...place, path: 'src/b.ts' }, files, 'base')).toBe(false)
  })
  it('正在编辑的内容盖住已保存的；刚新建的也显示；删掉的不显示', () => {
    const view: Pick<ReviewView, 'drafts' | 'version'> = { version: 2, drafts: [{ id: 'a', body: '旧', anchor }, { id: 'b', body: 'b', anchor }] }
    const local: Record<string, ReviewDraft> = { a: { id: 'a', body: '新', anchor }, c: { id: 'c', body: '', anchor } }
    const r = mergeDrafts(view, local, new Set(['b']))
    expect(r.map((d) => [d.id, d.body])).toEqual([['a', '新'], ['c', '']])
    expect(r[1]?.place).toEqual({ path: 'src/a.ts', start: 3, end: 4, outdated: false })
  })
  it('没写字的不提交；重新打开已解决的意见可以不写字', () => {
    const drafts: ReviewDraft[] = [{ id: '1', body: ' ', anchor }, { id: '2', body: '改', anchor }, { id: '3', body: '', threadId: 'C-1' }, { id: '4', body: '', threadId: 'C-2' }]
    expect(submittableDrafts(drafts, [thread('C-1', true), thread('C-2', false)]).map((d) => d.id)).toEqual(['2', '3'])
  })
  it('合入前提醒没提交和没解决的意见', () => {
    expect(mergeWarning(0, 0)).toBeUndefined()
    expect(mergeWarning(2, 1)).toBe('2 条意见还没提交，1 条意见还没解决。仍然合入吗？')
  })
})

describe('检查结果', () => {
  const v = (checks: ReviewVersion['checks'], tests: number): Pick<ReviewVersion, 'checks' | 'files'> => ({ checks, files: Array.from({ length: tests }, (_, i) => ({ path: `t${i}.test.ts`, change: 'modified' as const, group: 'test' as const, kind: 'text' as const, ...countChanges('a', 'b') })) })
  const ok = { command: 'demo check', status: 'passed' as const, output: '' }
  it('没设置直改检查写「未设置」，不写成通过', () => {
    expect(directCheckView(v({}, 0))).toMatchObject({ label: '未设置', tone: 'none' })
    expect(directCheckView(v({ direct: [] }, 0)).label).toBe('未设置')
    expect(directCheckView(v({ direct: [ok, { ...ok, status: 'failed' }] }, 0))).toMatchObject({ label: '✗ 1 条失败', tone: 'bad' })
  })
  it('改了单元测试但没跑要写出来', () => {
    expect(testCheckView(v({}, 0)).label).toBe('没有修改')
    expect(testCheckView(v({}, 2)).label).toBe('2 个文件，还没运行')
    expect(testCheckView(v({ tests: [ok] }, 1)).label).toBe('✓ 1 个文件通过')
  })
})

it('审查讨论的状态说法不同，其他讨论不变', () => {
  expect(discussionStatusLabel({ status: 'needs-user', review: true })).toBe('等你审查')
  expect(discussionStatusLabel({ status: 'answered', review: true })).toBe('修改中')
  expect(discussionStatusLabel({ status: 'needs-user' })).toBe('等待回答')
})
