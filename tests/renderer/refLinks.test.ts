import { describe, expect, it } from 'vitest'
import { buildRefIndex, findRefs, remarkRefLinks, REF_HREF_PREFIX, type RefSources } from '../../src/renderer/refLinks'

const sources = (over: Partial<RefSources> = {}): RefSources => ({
  tasks: [{ id: 'TK-3', title: '导航按钮' }],
  discussions: [
    { id: 'D-5', title: '引用系统', repoPath: undefined },
    { id: 'D-6', title: '需求文档', repoPath: 'docs/requirements/demo.md' }
  ],
  phases: [{ id: 'P-2', title: '第二阶段' }],
  schedulers: [{ id: 'S-1', title: '每周报告', name: 'weekly' }],
  monitors: [{ name: 'm-1', config: { monitorId: 1, displayName: '构建监视' } as never }],
  sessionConfigs: [
    { role: 'architect', workerId: 0, displayName: 'Architect' },
    { role: 'worker-1', workerId: 1, displayName: 'W-H-1' }
  ],
  runtimes: [
    { role: 'architect', name: 'demo-architect' },
    { role: 'worker-1', name: 'demo-worker-1' }
  ],
  ...over
})

const refsOf = (text: string, src = sources()): string[] =>
  findRefs(text, buildRefIndex(src)).map((m) => `${text.slice(m.start, m.end)}→${m.target.ref}`)

describe('findRefs：存在的对象', () => {
  it('识别 TK / D / P / S / W / M 编号', () => {
    expect(refsOf('见 TK-3、D-5 与 P-2，计划 S-1，负责人 W-1，监视 M-1。')).toEqual([
      'TK-3→TK-3',
      'D-5→D-5',
      'P-2→P-2',
      'S-1→S-1',
      'W-1→session:demo-worker-1',
      'M-1→monitor:m-1'
    ])
  })

  it('编号大小写不敏感，`@W-1` 前缀不影响', () => {
    expect(refsOf('@W-1 看 tk-3')).toEqual(['W-1→session:demo-worker-1', 'tk-3→TK-3'])
  })

  it('显示名也链接（worker / Monitor），带中文名不做单词边界', () => {
    expect(refsOf('请 Architect 和 构建监视 处理')).toEqual(['Architect→session:demo-architect', '构建监视→monitor:m-1'])
    expect(refsOf('Architects 不算')).toEqual([])
  })

  it('已绑定讨论的仓库文件路径链接到该讨论，路径前后是路径字符时不算', () => {
    expect(refsOf('改 docs/requirements/demo.md。')).toEqual(['docs/requirements/demo.md→D-6'])
    expect(refsOf('改 docs/requirements/demo.md.bak')).toEqual([])
    expect(refsOf('改 x/docs/requirements/demo.md')).toEqual([])
  })

  it('悬停标题取对象当前的标题 / 显示名（改名后重建索引即更新）', () => {
    const before = findRefs('W-1', buildRefIndex(sources()))[0].target.title
    expect(before).toBe('W-1（W-H-1）')
    const after = findRefs('W-1', buildRefIndex(sources({ sessionConfigs: [{ role: 'worker-1', workerId: 1, displayName: '新名字' }] })))[0].target.title
    expect(after).toBe('W-1（新名字）')
    expect(refsOf('找 W-H-1', sources({ sessionConfigs: [{ role: 'worker-1', workerId: 1, displayName: '新名字' }] }))).toEqual([])
    expect(refsOf('找 新名字', sources({ sessionConfigs: [{ role: 'worker-1', workerId: 1, displayName: '新名字' }] }))).toEqual(['新名字→session:demo-worker-1'])
  })
})

describe('findRefs：不存在 / 不该链接', () => {
  it('不存在的编号不链接；编号前后是单词字符 / 连字符时不算', () => {
    expect(refsOf('TK-99 与 D-50 与 W-7 与 M-9')).toEqual([])
    expect(refsOf('XTK-3 TK-3x TK-3-1')).toEqual([])
  })

  it('没有运行中的会话（无法打开）的 worker 不链接', () => {
    expect(refsOf('W-1', sources({ runtimes: [] }))).toEqual([])
  })

  it('已归档的 Monitor 不链接', () => {
    expect(refsOf('M-1', sources({ monitors: [{ name: 'm-1', config: { monitorId: 1, archived: true } as never }] }))).toEqual([])
  })

  it('单字符显示名不按名字链接', () => {
    expect(refsOf('甲 来了', sources({ sessionConfigs: [{ role: 'worker-1', workerId: 1, displayName: '甲' }] }))).toEqual([])
  })
})

interface Node {
  type: string
  value?: string
  url?: string
  title?: string | null
  children?: Node[]
}
const run = (tree: Node): Node => {
  remarkRefLinks(buildRefIndex(sources()))()(tree)
  return tree
}

describe('remarkRefLinks', () => {
  it('把文本节点拆成 文本 + 链接 + 文本', () => {
    const tree = run({ type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: '先做 TK-3 再说' }] }] })
    const kids = tree.children?.[0].children ?? []
    expect(kids.map((k) => k.type)).toEqual(['text', 'link', 'text'])
    expect(kids[1].url).toBe(`${REF_HREF_PREFIX}TK-3`)
    expect(kids[1].title).toBe('TK-3 导航按钮')
    expect(kids[1].children?.[0].value).toBe('TK-3')
  })

  it('行内代码 / 代码块 / 已有链接里的文本不处理', () => {
    const tree = run({
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'inlineCode', value: 'TK-3' }, { type: 'link', url: 'https://example.com', children: [{ type: 'text', value: 'D-5' }] }] },
        { type: 'code', value: 'TK-3' }
      ]
    })
    expect(tree.children?.[0].children?.map((k) => k.type)).toEqual(['inlineCode', 'link'])
    expect(tree.children?.[0].children?.[1].url).toBe('https://example.com')
    expect(tree.children?.[0].children?.[1].children?.[0].type).toBe('text')
  })

  it('强调、列表等嵌套里的文本照常处理', () => {
    const tree = run({ type: 'root', children: [{ type: 'paragraph', children: [{ type: 'strong', children: [{ type: 'text', value: 'D-5' }] }] }] })
    expect(tree.children?.[0].children?.[0].children?.[0].type).toBe('link')
  })
})
