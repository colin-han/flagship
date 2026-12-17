import { describe, expect, it } from 'vitest'
import { buildFileTree, compactSingleDirs, compactStorageKey, expandedKey, fileTreeTarget, filterFiles, flattenTree, isActiveFile, isDirExpanded, loadAllDefault, loadCompactEnabled, loadExpandedFor, saveAllDefault, saveCompactEnabled, saveExpandedFor } from '../../src/renderer/fileTreeLogic'
import type { KvStorage } from '../../src/renderer/rightPanelLogic'

const discussions = [
  { id: 'D-6', repoPath: 'docs/guide.md' },
  { id: 'D-9', repoPath: './notes.html' },
  { id: 'D-1', repoPath: undefined }
]

describe('buildFileTree（TK-32：集成目录文件树）', () => {
  it('目录在前、文件在后，同类按名字自然排序（不区分大小写，数字按数值：2- 排在 10- 前）', () => {
    const tree = buildFileTree(['10-x.md', '2-x.md', 'README.md', 'docs/guide.md', 'App.tsx', 'src/a.ts', 'src/deep/b.ts'])
    expect(tree.map((n) => [n.name, n.dir])).toEqual([
      ['docs', true],
      ['src', true],
      ['2-x.md', false],
      ['10-x.md', false],
      ['App.tsx', false],
      ['README.md', false]
    ])
    const src = tree.find((n) => n.path === 'src')
    expect(src?.children.map((c) => c.name)).toEqual(['deep', 'a.ts'])
    expect(src?.children[0]?.children[0]).toMatchObject({ path: 'src/deep/b.ts', dir: false })
  })

  it('空列表给空树；路径不带前导 ./', () => {
    expect(buildFileTree([])).toEqual([])
    const t = buildFileTree(['a/b.md'])
    expect(t[0]).toMatchObject({ name: 'a', path: 'a', dir: true, children: [{ name: 'b.md', path: 'a/b.md', dir: false, children: [] }] })
  })
})

describe('filterFiles（TK-32：路径筛选）', () => {
  const files = ['README.md', 'docs/Guide.md', 'src/a.ts']
  it('不区分大小写的子串匹配，返回完整相对路径', () => {
    expect(filterFiles(files, 'guide')).toEqual(['docs/Guide.md'])
    expect(filterFiles(files, 'MD')).toEqual(['README.md', 'docs/Guide.md'])
  })
  it('空 / 纯空白查询不筛选', () => {
    expect(filterFiles(files, '')).toEqual([])
    expect(filterFiles(files, '   ')).toEqual([])
  })
})

describe('目录展开状态按项目存储（TK-32，做法同 TK-436）', () => {
  const mem = (init: Record<string, string> = {}): KvStorage & { data: Record<string, string> } => {
    const data = { ...init }
    return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) }
  }
  it('读写与默认值：没有记录时空表（一级目录默认展开由渲染时决定）', () => {
    const s = mem()
    saveExpandedFor(s, 'alpha', { docs: true })
    expect(loadExpandedFor(s, 'alpha')).toEqual({ docs: true })
    expect(loadExpandedFor(mem(), 'alpha')).toEqual({})
    expect(expandedKey('alpha')).toBe('flagship.fileTree.expanded:alpha')
  })
  it('存储抛错时读默认、写不抛', () => {
    const broken: KvStorage = { getItem: () => { throw new Error('x') }, setItem: () => { throw new Error('x') } }
    expect(loadExpandedFor(broken, 'a')).toEqual({})
    expect(() => saveExpandedFor(broken, 'a', { docs: true })).not.toThrow()
  })
})

describe('fileTreeTarget / isActiveFile（TK-32：定位与高亮）', () => {
  it('file: 引用 → 文件路径与其全部上级目录', () => {
    expect(fileTreeTarget('file:docs/guide.md', discussions)).toEqual({ path: 'docs/guide.md', dirs: ['docs'] })
    expect(fileTreeTarget('file:src/a/b.ts:12', discussions)).toEqual({ path: 'src/a/b.ts', dirs: ['src', 'src/a'] })
  })
  it('detailRef 是绑定了该文件的讨论 id → 该文件；路径按 normalizeFileRef 归一化比较', () => {
    expect(fileTreeTarget('D-6', discussions)).toEqual({ path: 'docs/guide.md', dirs: ['docs'] })
    expect(fileTreeTarget('D-9', discussions)).toEqual({ path: 'notes.html', dirs: [] })
  })
  it('普通讨论 / 任务号 / 空引用 → undefined', () => {
    expect(fileTreeTarget('D-1', discussions)).toBeUndefined()
    expect(fileTreeTarget('TK-1', discussions)).toBeUndefined()
    expect(fileTreeTarget(null, discussions)).toBeUndefined()
    expect(fileTreeTarget('git:remote', discussions)).toBeUndefined()
  })
  it('isActiveFile：file: 引用或绑定讨论命中该文件；别的文件不命中', () => {
    expect(isActiveFile('file:docs/guide.md', 'docs/guide.md', discussions)).toBe(true)
    expect(isActiveFile('D-6', 'docs/guide.md', discussions)).toBe(true)
    expect(isActiveFile('D-6', 'src/a.ts', discussions)).toBe(false)
    expect(isActiveFile(null, 'docs/guide.md', discussions)).toBe(false)
  })
})

describe('compactSingleDirs（本机看板 TK-39：单目录合并）', () => {
  it('连续多级只有一个子目录的目录合成一条链：label 用 › 连接，path 是链的最末目录，children 是链末的内容', () => {
    const tree = buildFileTree(['src/main/controller/App.tsx'])
    const compact = compactSingleDirs(tree, true)
    expect(compact).toHaveLength(1)
    const chain = compact[0]
    expect(chain).toMatchObject({ label: 'src › main › controller', path: 'src/main/controller', dir: true })
    expect(chain.chain).toEqual(['src', 'src/main', 'src/main/controller'])
    expect(chain.children.map((c) => c.path)).toEqual(['src/main/controller/App.tsx'])
    // 文件行不带链
    expect(chain.children[0]?.chain).toBeUndefined()
    expect(chain.children[0]?.label).toBe('App.tsx')
  })

  it('目录里有文件、或有多于一个子目录时不合并；文件-only 目录不合并', () => {
    // lib 下有文件 a.ts 和子目录 x：lib 不合并，x 照常一行
    const t1 = compactSingleDirs(buildFileTree(['lib/a.ts', 'lib/x/b.ts']), true)
    expect(t1.map((n) => n.label)).toEqual(['lib'])
    expect(t1[0]?.chain).toBeUndefined()
    expect(t1[0]?.children.map((n) => [n.label, n.chain])).toEqual([
      ['x', undefined],
      ['a.ts', undefined]
    ])
    // a1 只有子目录 p，但 p 里有文件 r.txt 和子目录 q：a1 与 p 合成链，链末是 p
    const t2 = compactSingleDirs(buildFileTree(['a1/p/q/deep.txt', 'a1/p/r.txt']), true)
    expect(t2[0]).toMatchObject({ label: 'a1 › p', path: 'a1/p' })
    expect(t2[0]?.chain).toEqual(['a1', 'a1/p'])
    expect(t2[0]?.children.map((n) => n.label).sort()).toEqual(['q', 'r.txt'])
    // 只有文件没有子目录：不合并
    const t3 = compactSingleDirs(buildFileTree(['docs/readme.md']), true)
    expect(t3[0]?.label).toBe('docs')
    expect(t3[0]?.chain).toBeUndefined()
  })

  it('开关关闭时原样返回（不带链、label = 原名），树结构不变', () => {
    const files = ['src/main/controller/App.tsx', 'lib/a.ts']
    const off = compactSingleDirs(buildFileTree(files), false)
    expect(off.map((n) => [n.label, n.chain])).toEqual([
      ['lib', undefined],
      ['src', undefined]
    ])
    expect(off[1]?.children[0]?.label).toBe('main')
  })

  it('链里混着普通目录也各归其位：src（链到 main）下有 controller 与文件', () => {
    const t = compactSingleDirs(buildFileTree(['src/main/controller/x.ts', 'src/main/README.md']), true)
    // src/main 有文件 README → 不再向下并；src 只有 main → src 与 main 合成链，链末 src/main
    expect(t[0]).toMatchObject({ label: 'src › main', path: 'src/main' })
    expect(t[0]?.chain).toEqual(['src', 'src/main'])
    expect(t[0]?.children.map((n) => n.label)).toEqual(['controller', 'README.md']) // 目录在前
  })
})

describe('flattenTree（本机看板 TK-39：可见行与缩进深度）', () => {
  const tree = (): ReturnType<typeof compactSingleDirs> =>
    compactSingleDirs(buildFileTree(['src/main/controller/App.tsx', 'src/main/controller/util.ts', 'docs/guide.md', 'README.md']), true)
  // 展开后的树：src › main（链，src/main 有文件 guide.md？不——docs 下是 guide.md）
  // 实际结构：src › main › controller（链）；docs（文件-only 目录）；README.md

  it('全部展开时深度逐级递增：链行 0，链末的子行 1；折叠的目录不出现子行', () => {
    const rows = flattenTree(tree(), true, { 'src/main/controller': true, docs: false })
    const depthOf = (p: string): number | undefined => rows.find((r) => r.node.path === p)?.depth
    expect(depthOf('src/main/controller')).toBe(0) // 链行（顶层）
    expect(depthOf('src/main/controller/App.tsx')).toBe(1)
    expect(depthOf('src/main/controller/util.ts')).toBe(1)
    expect(depthOf('docs')).toBe(0)
    expect(depthOf('docs/guide.md')).toBeUndefined() // docs 折叠：文件行不可见
    expect(depthOf('README.md')).toBe(0)
  })

  it('非顶层目录行的默认展开由 topLevel=false 决定，展开后子行深度 = 父行 + 1', () => {
    const rows = flattenTree(tree(), true, { 'src/main/controller': true, docs: true })
    expect(rows.find((r) => r.node.path === 'docs')?.depth).toBe(0)
    expect(rows.find((r) => r.node.path === 'docs/guide.md')?.depth).toBe(1)
    // 链行记录 topLevel（默认展开规则用）：顶层链行 topLevel=true
    expect(rows.find((r) => r.node.path === 'src/main/controller')?.topLevel).toBe(true)
    expect(rows.find((r) => r.node.path === 'docs')?.topLevel).toBe(true)
  })

  it('自动定位（链末为目标文件所在目录）：把 fileTreeTarget 给出的全部上级目录置为展开后，目标文件行可见', () => {
    const files = ['src/main/controller/App.tsx']
    const expandedAll: Record<string, boolean> = {}
    for (const d of fileTreeTarget(`file:src/main/controller/App.tsx`, [])?.dirs ?? []) expandedAll[d] = true
    const rows = flattenTree(compactSingleDirs(buildFileTree(files), true), true, expandedAll)
    expect(rows.some((r) => r.node.path === 'src/main/controller/App.tsx')).toBe(true)
  })

  it('自动定位（目标在链中间一级的目录里，如链末 src/main 下有 README）：同样展开到可见', () => {
    const files = ['src/main/README.md', 'src/main/controller/x.ts']
    const expandedAll: Record<string, boolean> = {}
    for (const d of fileTreeTarget('file:src/main/README.md', [])?.dirs ?? []) expandedAll[d] = true
    const rows = flattenTree(compactSingleDirs(buildFileTree(files), true), true, expandedAll)
    expect(rows.some((r) => r.node.path === 'src/main/README.md')).toBe(true)
  })
})

describe('合并单目录开关的存储（本机看板 TK-39）', () => {
  const mem = (init: Record<string, string> = {}): KvStorage & { data: Record<string, string> } => {
    const data = { ...init }
    return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) }
  }
  it('缺省开启；写 false 读回 false；键为 flagship.fileTree.compact', () => {
    const s = mem()
    expect(loadCompactEnabled(s)).toBe(true)
    expect(compactStorageKey).toBe('flagship.fileTree.compact')
    saveCompactEnabled(s, false)
    expect(loadCompactEnabled(s)).toBe(false)
    saveCompactEnabled(s, true)
    expect(loadCompactEnabled(s)).toBe(true)
  })
  it('损坏的值按缺省（开）处理', () => {
    expect(loadCompactEnabled(mem({ 'flagship.fileTree.compact': 'xyz' }))).toBe(true)
  })
})

describe('整体默认值：全部展开 / 全部收起（本机看板 TK-45）', () => {
  const mem = (init: Record<string, string> = {}): KvStorage & { data: Record<string, string> } => {
    const data = { ...init }
    return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) }
  }
  // src › main › controller（链）+ docs（文件-only 目录）+ 根下直接放的 README
  const files = ['src/main/controller/App.tsx', 'src/main/controller/util.ts', 'docs/guide.md', 'README.md']
  const tree = (): ReturnType<typeof compactSingleDirs> => compactSingleDirs(buildFileTree(files), true)

  it('读写与键名；未设置 / 损坏返回 undefined；写 undefined 清除', () => {
    const s = mem()
    expect(loadAllDefault(s, 'alpha')).toBeUndefined()
    saveAllDefault(s, 'alpha', 'closed')
    expect(loadAllDefault(s, 'alpha')).toBe('closed')
    expect(loadAllDefault(s, 'alpha')).toBeDefined()
    saveAllDefault(s, 'alpha', undefined)
    expect(loadAllDefault(s, 'alpha')).toBeUndefined()
    saveAllDefault(s, 'alpha', 'open')
    expect(loadAllDefault(s, 'alpha')).toBe('open')
  })

  it('isDirExpanded 的叠加顺序：单个覆盖 → 整体默认值 → 一级默认展开、其余折叠', () => {
    expect(isDirExpanded('docs', true, {}, undefined)).toBe(true) // 未设置：一级默认展开
    expect(isDirExpanded('src/main/controller', true, {}, undefined)).toBe(true) // 链行也在顶层，默认展开
    expect(isDirExpanded('src/main/controller', false, {}, undefined)).toBe(false) // 非顶层（链中间看不到，防御）默认折叠
    expect(isDirExpanded('docs', true, {}, 'closed')).toBe(false) // 整体收起：一级也收
    expect(isDirExpanded('src/main/controller', true, {}, 'open')).toBe(true) // 整体展开
    expect(isDirExpanded('docs', true, { docs: false }, 'open')).toBe(false) // 单个覆盖最优先
    expect(isDirExpanded('docs', true, { docs: true }, 'closed')).toBe(true)
  })

  it('先全部收起再单独展开一个目录：只有它展开（模拟覆盖表里的单个 true 叠加在 closed 上）', () => {
    const saved = { docs: true } // 全部收起后用户点开 docs
    const rows = flattenTree(tree(), true, saved, 'closed')
    expect(rows.some((r) => r.node.path === 'docs/guide.md')).toBe(true) // docs 展开
    expect(rows.some((r) => r.node.path === 'src/main/controller/App.tsx')).toBe(false) // 链仍收起
  })

  it('先全部展开再单独收起一个目录：只有它收起', () => {
    const saved = { docs: false } // 全部展开后用户点收 docs
    const rows = flattenTree(tree(), true, saved, 'open')
    expect(rows.some((r) => r.node.path === 'docs/guide.md')).toBe(false)
    expect(rows.some((r) => r.node.path === 'src/main/controller/util.ts')).toBe(true)
  })

  it('整体收起时一级目录全部收起，树只剩一级的目录行；根下直接放的文件仍然显示', () => {
    const rows = flattenTree(tree(), true, {}, 'closed')
    const paths = rows.map((r) => r.node.path)
    expect(paths).toContain('src/main/controller') // 一级链行还在
    expect(paths).toContain('docs')
    expect(paths).toContain('README.md') // 根下直接放的文件显示
    expect(paths).not.toContain('docs/guide.md')
    expect(paths).not.toContain('src/main/controller/App.tsx')
    // 目录行本身是可见行（可再点开），只有子行不出现（排序：docs 在 src 前）
    expect(rows.filter((r) => r.node.dir).map((r) => r.node.path)).toEqual(['docs', 'src/main/controller'])
  })

  it('整体展开时各级目录全部展开，所有文件可见', () => {
    const rows = flattenTree(tree(), true, {}, 'open')
    for (const p of files) expect(rows.some((r) => r.node.path === p)).toBe(true)
  })

  it('未设置时与旧行为一致：一级目录（含顶层链行）展开、非一级折叠', () => {
    const rows = flattenTree(tree(), true, {})
    expect(rows.some((r) => r.node.path === 'docs/guide.md')).toBe(true) // docs 是一级（文件-only 不合并），默认展开
    expect(rows.some((r) => r.node.path === 'src/main/controller/App.tsx')).toBe(true) // 顶层链行默认展开，子行可见
    // 非一级目录默认折叠：lib 有文件不合并（一级、默认展开），其子目录 x 只有 y → 合成链 x › y（path = lib/x/y，非一级、默认折叠）
    const deep = compactSingleDirs(buildFileTree(['lib/x/y/deep.txt', 'lib/root.txt']), true)
    const deepRows = flattenTree(deep, true, { 'lib/x/y': true }) // 手动展开链（键 = 链最末目录路径）
    expect(deepRows.some((r) => r.node.path === 'lib/x/y/deep.txt')).toBe(true)
    const deepRowsDefault = flattenTree(deep, true, {})
    expect(deepRowsDefault.some((r) => r.node.path === 'lib/x/y/deep.txt')).toBe(false) // 未展开时不可见
  })

  it('读旧格式的存储数据不报错、行为不变：键里只有覆盖表、没有整体默认值', () => {
    const s = mem({ [expandedKey('alpha')]: JSON.stringify({ docs: false }) })
    expect(loadExpandedFor(s, 'alpha')).toEqual({ docs: false })
    expect(loadAllDefault(s, 'alpha')).toBeUndefined()
    const rows = flattenTree(tree(), true, loadExpandedFor(s, 'alpha'))
    expect(rows.some((r) => r.node.path === 'docs/guide.md')).toBe(false) // 覆盖表生效
    expect(rows.some((r) => r.node.path === 'src/main/controller')).toBe(true) // 一级链行按旧默认折叠但行本身可见
  })

  it('按项目隔离：alpha 的整体默认值不影响 beta', () => {
    const s = mem()
    saveAllDefault(s, 'alpha', 'closed')
    expect(loadAllDefault(s, 'beta')).toBeUndefined()
    expect(loadAllDefault(s, 'alpha')).toBe('closed')
  })
})


