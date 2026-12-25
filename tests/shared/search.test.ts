import { describe, expect, it } from 'vitest'
import { makeSnippet, parseQuery, pushRecent, resolveRecent, searchDocs, subsequence, terminalRef, type SearchDoc } from '../../src/shared/search'
import { initialsOf } from '../../src/main/search/searchDocs'

/** 构造测试用文档：标题 / 名字自动附拼音首字母。 */
function doc(p: Partial<SearchDoc> & Pick<SearchDoc, 'kind' | 'key'>): SearchDoc {
  return {
    label: p.key,
    done: false,
    meta: [],
    actions: [{ type: 'detail', label: '打开详情', target: p.key }],
    refs: [p.key],
    ...p,
    ...(p.title ? { titleInitials: initialsOf(p.title) } : {}),
    ...(p.name ? { nameInitials: initialsOf(p.name) } : {})
  }
}
const task = (n: number, title: string, extra: Partial<SearchDoc> = {}): SearchDoc => doc({ kind: 'task', key: `TK-${n}`, num: n, title, ...extra })
const keys = (r: ReturnType<typeof searchDocs>): string[] => r.groups.flatMap((g) => g.hits.map((h) => h.doc.key))

describe('parseQuery', () => {
  it('编号模式：单字母、带数字、带短横线、tk、大小写不敏感', () => {
    expect(parseQuery('t')).toEqual({ id: { kind: 'task', digits: '' }, terms: [] })
    expect(parseQuery('T30')).toEqual({ id: { kind: 'task', digits: '30' }, terms: [] })
    expect(parseQuery(' tk-3 ')).toEqual({ id: { kind: 'task', digits: '3' }, terms: [] })
    expect(parseQuery('TK')).toEqual({ id: { kind: 'task', digits: '' }, terms: [] })
    expect(parseQuery('w1').id).toEqual({ kind: 'agent', digits: '1' })
    expect(parseQuery('m').id?.kind).toBe('monitor')
    expect(parseQuery('s-2').id).toEqual({ kind: 'scheduler', digits: '2' })
    expect(parseQuery('d').id?.kind).toBe('discussion')
    expect(parseQuery('p1').id?.kind).toBe('phase')
  })
  it('文本模式：拆词、小写、去重；不符合编号格式的按文本', () => {
    expect(parseQuery('Foo  bar foo')).toEqual({ terms: ['foo', 'bar'] })
    expect(parseQuery('tk3x')).toEqual({ terms: ['tk3x'] })
    expect(parseQuery('x1')).toEqual({ terms: ['x1'] })
  })
  it('类型前缀', () => {
    expect(parseQuery('t: 搜索 浮层')).toEqual({ kind: 'task', terms: ['搜索', '浮层'] })
    expect(parseQuery('d:12')).toEqual({ kind: 'discussion', terms: ['12'] })
    expect(parseQuery('t:3')).toEqual({ kind: 'task', terms: ['3'] })
    expect(parseQuery('t:t3')).toEqual({ kind: 'task', id: { kind: 'task', digits: '3' }, terms: [] })
  })
})

describe('subsequence / makeSnippet', () => {
  it('子序列匹配要求顺序且跨度有限', () => {
    expect(subsequence('global search', 'gls')).toBe(true)
    expect(subsequence('global search', 'sgl')).toBe(false)
    expect(subsequence('a' + 'x'.repeat(40) + 'b', 'ab')).toBe(false)
    expect(subsequence('abc', 'a')).toBe(false)
  })
  it('片段以命中为中心并标出位置', () => {
    const s = makeSnippet(`${'前'.repeat(50)}关键词${'后'.repeat(100)}`, ['关键词'])
    expect(s?.text.startsWith('…')).toBe(true)
    expect(s?.text.endsWith('…')).toBe(true)
    const [a, b] = s?.ranges[0] ?? [0, 0]
    expect(s?.text.slice(a, b)).toBe('关键词')
  })
})

describe('searchDocs：编号模式', () => {
  const docs = [task(3, '三'), task(30, '三十'), task(13, '十三'), task(31, '三十一'), task(300, '三百'), doc({ kind: 'discussion', key: 'D-3', num: 3, title: '讨论三' })]
  it('单字母列出该类全部（按编号）', () => {
    const r = searchDocs(docs, 't', 'task')
    expect(r.idMode).toBe(true)
    expect(keys(r)).toEqual(['TK-3', 'TK-13', 'TK-30', 'TK-31', 'TK-300'])
  })
  it('前缀匹配，精确相等的排第一', () => {
    expect(keys(searchDocs(docs, 't3', 'task'))).toEqual(['TK-3', 'TK-30', 'TK-31', 'TK-300'])
    expect(keys(searchDocs(docs, 'tk30', 'task'))).toEqual(['TK-30', 'TK-300'])
  })
  it('「全部」页签只出现该类', () => {
    const r = searchDocs(docs, 'd3', 'all')
    expect(r.groups.map((g) => g.kind)).toEqual(['discussion'])
  })
})

describe('searchDocs：文本模式四档', () => {
  const now = '2026-11-27T10:00:00.000Z'
  const docs = [
    task(1, '关闭窗口后台运行', { content: '正文里提到 搜索', contentLabel: '正文', updatedAt: now }),
    task(2, '全局搜索浮层', { content: '无关', updatedAt: '2026-11-01T00:00:00.000Z' }),
    task(3, '别的', { history: [{ label: '进展记录 · 11-25', text: 'W-1：完成 搜索 索引' }] }),
    doc({ kind: 'agent', key: 'flagship-worker-1', label: 'W-1', num: 1, name: '搜索达人', actions: [] })
  ]
  it('名字 > 标题 > 内容 > 历史记录', () => {
    const r = searchDocs(docs, '搜索', 'all')
    const tiers = Object.fromEntries(r.groups.flatMap((g) => g.hits.map((h) => [h.doc.key, h.tier])))
    expect(tiers).toEqual({ 'flagship-worker-1': 'name', 'TK-2': 'title', 'TK-1': 'content', 'TK-3': 'history' })
    expect(keys(searchDocs(docs, '搜索', 'task'))).toEqual(['TK-2', 'TK-1', 'TK-3'])
  })
  it('内容 / 历史命中带片段与位置', () => {
    const hits = searchDocs(docs, '搜索', 'task').groups[0].hits
    expect(hits[1].where).toBe('正文')
    expect(hits[2].where).toBe('进展记录 · 11-25')
    const s = hits[2].snippet
    expect(s && s.text.slice(s.ranges[0][0], s.ranges[0][1])).toBe('搜索')
  })
  it('多个词 AND，大小写不敏感', () => {
    expect(keys(searchDocs([task(1, 'Global Search'), task(2, 'global only')], 'GLOBAL search', 'task'))).toEqual(['TK-1'])
  })
  it('名字 / 标题支持子序列模糊与拼音首字母；内容只做包含匹配', () => {
    expect(keys(searchDocs(docs, 'gbck', 'task'))).toEqual(['TK-1'])
    expect(keys(searchDocs(docs, 'qjss', 'task'))).toEqual(['TK-2'])
    expect(keys(searchDocs(docs, 'ssdr', 'agent'))).toEqual(['flagship-worker-1'])
    expect(keys(searchDocs([task(1, 'global search')], 'glsr', 'task'))).toEqual(['TK-1'])
    expect(keys(searchDocs([task(1, 'x', { content: 'global search' })], 'glsr', 'task'))).toEqual([])
  })
  it('同档内：包含在模糊之前，未结束在前，再按更新时间倒序', () => {
    const list = [
      task(1, '搜索 A', { done: true, updatedAt: '2026-11-26T00:00:00.000Z' }),
      task(2, '搜索 B', { updatedAt: '2026-11-01T00:00:00.000Z' }),
      task(3, '搜索 C', { updatedAt: '2026-11-20T00:00:00.000Z' }),
      task(4, '搜x索', { updatedAt: '2026-11-27T00:00:00.000Z' })
    ]
    expect(keys(searchDocs(list, '搜索', 'task'))).toEqual(['TK-3', 'TK-2', 'TK-1', 'TK-4'])
  })
  it('类型前缀限定类型并改变生效页签', () => {
    const r = searchDocs(docs, 'w:搜索', 'all')
    expect(r.tab).toBe('agent')
    expect(keys(r)).toEqual(['flagship-worker-1'])
  })
})

describe('searchDocs：分组与更多', () => {
  const docs = [...Array.from({ length: 8 }, (_, i) => task(i + 1, `搜索 ${i + 1}`)), doc({ kind: 'phase', key: 'P-1', num: 1, name: '搜索阶段' }), doc({ kind: 'discussion', key: 'D-1', num: 1, title: '搜索讨论' })]
  it('「全部」按 任务、讨论、agent、Monitor、scheduler、阶段 分组，每组最多 5 条，total 为总数', () => {
    const r = searchDocs(docs, '搜索', 'all')
    expect(r.groups.map((g) => g.kind)).toEqual(['task', 'discussion', 'phase'])
    expect(r.groups[0].hits).toHaveLength(5)
    expect(r.groups[0].total).toBe(8)
  })
  it('单类型页签显示完整列表', () => {
    expect(searchDocs(docs, '搜索', 'task').groups[0].hits).toHaveLength(8)
  })
  it('编号模式下精确命中所在的组排最前', () => {
    const r = searchDocs([task(10, 'a'), task(1, 'b'), doc({ kind: 'phase', key: 'P-1', num: 1, name: 'p' })], 'p1', 'all')
    expect(r.groups[0].kind).toBe('phase')
  })
  it('空输入返回空分组', () => {
    expect(searchDocs(docs, '  ', 'all').groups).toEqual([])
  })
})

describe('最近访问', () => {
  it('pushRecent：同一 ref 移到最前并限制条数', () => {
    let list = pushRecent([], 'TK-1', 'a')
    list = pushRecent(list, 'D-1', 'b')
    list = pushRecent(list, 'TK-1', 'c')
    expect(list.map((e) => e.ref)).toEqual(['TK-1', 'D-1'])
    expect(pushRecent(list, 'X', 'd', 2).map((e) => e.ref)).toEqual(['X', 'TK-1'])
  })
  it('resolveRecent：按 ref 别名找对象、同一对象去重、跳过已删除，最多 10 条', () => {
    const agent = doc({ kind: 'agent', key: 'p-worker-1', label: 'W-1', refs: ['session:p-worker-1', terminalRef('p-worker-1')] })
    const docs = [task(1, 'a'), agent, ...Array.from({ length: 12 }, (_, i) => task(i + 10, `t${i}`))]
    const list = [{ ref: terminalRef('p-worker-1'), at: '' }, { ref: 'TK-404', at: '' }, { ref: 'session:p-worker-1', at: '' }, { ref: 'TK-1', at: '' }]
    expect(resolveRecent(list, docs).map((h) => h.doc.key)).toEqual(['p-worker-1', 'TK-1'])
    const many = Array.from({ length: 12 }, (_, i) => ({ ref: `TK-${i + 10}`, at: '' }))
    expect(resolveRecent(many, docs)).toHaveLength(10)
  })
})

describe('子任务命中时带着主任务（TK-574）', () => {
  const docs = [doc({ kind: 'task', key: 'TK-1', title: '换实现' }), doc({ kind: 'task', key: 'TK-2', title: '缓存模块', parentKey: 'TK-1' }), doc({ kind: 'task', key: 'TK-3', title: '缓存界面', parentKey: 'TK-1' })]
  const hits = (q: string): string[] => searchDocs(docs, q, 'task').groups.flatMap((g) => g.hits.map((h) => `${h.under ? '└' : ''}${h.doc.key}`))

  it('主任务没命中也列出，子任务排在它下面', () => {
    expect(hits('缓存模块')).toEqual(['TK-1', '└TK-2'])
  })

  it('主任务只列一次', () => {
    expect(hits('缓存')).toEqual(['TK-1', '└TK-2', '└TK-3'])
  })
})
