import { describe, expect, it } from 'vitest'
import { buildRows, changesByDir, compactStorageKey, dirChangesTitle, expandedKey, fileTreeTarget, filterFiles, isActiveFile, isDirExpanded, loadAllDefault, loadCompactEnabled, loadExpandedFor, saveAllDefault, saveCompactEnabled, saveExpandedFor } from '../../src/renderer/fileTreeLogic'
import type { KvStorage } from '../../src/renderer/rightPanelLogic'
import type { DirEntry, DirListing } from '../../src/shared/fileRefs'

/** 文件路径列表 → 各层目录内容（模拟全部读到）。 */
function listingsOf(files: readonly string[]): Record<string, DirListing> {
  const out: Record<string, DirListing> = { '': { dir: '', entries: [] } }
  for (const file of files) {
    const seg = file.split('/')
    let dir = ''
    seg.forEach((name, i) => {
      const isDir = i < seg.length - 1
      const list = ((out[dir] ??= { dir, entries: [] }).entries ??= [])
      if (!list.some((e) => e.name === name)) list.push({ name, dir: isDir })
      dir = dir === '' ? name : `${dir}/${name}`
    })
  }
  return out
}
const listing = (dir: string, entries: DirEntry[]): DirListing => ({ dir, entries })
const rowsOf = (listings: Record<string, DirListing>, expanded: Record<string, boolean> = {}, all?: 'open' | 'closed', compact = true): ReturnType<typeof buildRows> =>
  buildRows({ listings, expanded, compact, repos: [], ...(all ? { all } : {}) })

const discussions = [
  { id: 'D-6', repoPath: 'docs/guide.md' },
  { id: 'D-9', repoPath: './notes.html' },
  { id: 'D-1', repoPath: undefined }
]

describe('buildRows（TK-610：按磁盘目录逐层生成可见行）', () => {
  it('目录在前、文件在后，同类按名字自然排序（不区分大小写，数字按数值）', () => {
    const { rows } = rowsOf(listingsOf(['10-x.md', '2-x.md', 'README.md', 'docs/guide.md', 'App.tsx', 'src/a.ts']), {}, 'closed')
    expect(rows.map((r) => r.path)).toEqual(['docs', 'src', '2-x.md', '10-x.md', 'App.tsx', 'README.md'])
  })

  it('展开了但还没读的目录记在 wanted 里；收起的不读', () => {
    const listings = { '': listing('', [{ name: 'a', dir: true }, { name: 'b', dir: true }]) }
    expect(rowsOf(listings, { b: false }).wanted).toEqual(['a'])
  })

  it('被忽略的目录默认收起、变淡，「全部展开」也跳过；手动展开后里面的条目跟着变淡', () => {
    const listings = {
      '': listing('', [{ name: 'node_modules', dir: true, ignored: true }, { name: 'src', dir: true }]),
      node_modules: listing('node_modules', [{ name: 'x.js', dir: false }])
    }
    expect(rowsOf(listings).wanted).toEqual(['src'])
    expect(rowsOf(listings, {}, 'open').wanted).toEqual(['src'])
    const { rows } = rowsOf(listings, { node_modules: true })
    expect(rows.filter((r) => r.dimmed).map((r) => r.path)).toEqual(['node_modules', 'node_modules/x.js'])
  })

  it('子仓库与符号链接目录默认收起；子仓库不变淡、「全部展开」算在内，符号链接目录不自动展开', () => {
    const listings = { '': listing('', [{ name: 'api', dir: true, repo: true }, { name: 'alias', dir: true, link: 'dir' }]) }
    expect(rowsOf(listings).wanted).toEqual([])
    expect(rowsOf(listings, {}, 'open').wanted).toEqual(['api'])
    const api = rowsOf(listings).rows.find((r) => r.path === 'api')
    expect(api).toMatchObject({ dimmed: false, repo: { path: 'api' } })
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
  it('detailRef 是绑定了该文件的话题 id → 该文件；路径按 normalizeFileRef 归一化比较', () => {
    expect(fileTreeTarget('D-6', discussions)).toEqual({ path: 'docs/guide.md', dirs: ['docs'] })
    expect(fileTreeTarget('D-9', discussions)).toEqual({ path: 'notes.html', dirs: [] })
  })
  it('普通话题 / 任务号 / 空引用 → undefined', () => {
    expect(fileTreeTarget('D-1', discussions)).toBeUndefined()
    expect(fileTreeTarget('TK-1', discussions)).toBeUndefined()
    expect(fileTreeTarget(null, discussions)).toBeUndefined()
    expect(fileTreeTarget('git:remote', discussions)).toBeUndefined()
  })
  it('isActiveFile：file: 引用或绑定话题命中该文件；别的文件不命中', () => {
    expect(isActiveFile('file:docs/guide.md', 'docs/guide.md', discussions)).toBe(true)
    expect(isActiveFile('D-6', 'docs/guide.md', discussions)).toBe(true)
    expect(isActiveFile('D-6', 'src/a.ts', discussions)).toBe(false)
    expect(isActiveFile(null, 'docs/guide.md', discussions)).toBe(false)
  })
})

describe('合并单目录（本机看板 TK-39）', () => {
  it('连续只有一个子目录的目录链合成一行：path 是链末，head 是链首', () => {
    const { rows } = rowsOf(listingsOf(['src/main/controller/App.tsx']))
    expect(rows[0]).toMatchObject({ label: 'src › main › controller', path: 'src/main/controller', head: 'src', chain: true, depth: 0, open: true })
    expect(rows[1]).toMatchObject({ path: 'src/main/controller/App.tsx', depth: 1 })
  })

  it('目录里有文件或多于一个子目录时不合并；关闭开关时逐级显示', () => {
    expect(rowsOf(listingsOf(['lib/a.ts', 'lib/x/b.ts'])).rows.map((r) => r.label)).toEqual(['lib', 'x', 'a.ts'])
    expect(rowsOf(listingsOf(['src/main/a.ts']), {}, 'open', false).rows.map((r) => r.label)).toEqual(['src', 'main', 'a.ts'])
  })

  it('链头只读到一层时照样要接着读下一层；链的展开状态按链首记', () => {
    const listings = { '': listing('', [{ name: 'src', dir: true }]), src: listing('src', [{ name: 'main', dir: true }]) }
    expect(rowsOf(listings).wanted).toEqual(['src/main'])
    expect(rowsOf(listings, { src: false }).rows).toMatchObject([{ path: 'src/main', head: 'src', open: false }])
  })

  it('子仓库目录不和它的子目录合并', () => {
    const listings = {
      '': listing('', [{ name: 'backend', dir: true }]),
      backend: listing('backend', [{ name: 'api', dir: true, repo: true }]),
      'backend/api': listing('backend/api', [{ name: 'src', dir: true }])
    }
    expect(rowsOf(listings, { 'backend/api': true }).rows.map((r) => r.label)).toEqual(['backend', 'api', 'src'])
  })

  it('自动定位：把全部上级目录置为展开后目标文件可见', () => {
    const files = ['lib/x/y/deep.txt', 'lib/root.txt']
    const expanded = Object.fromEntries((fileTreeTarget('file:lib/x/y/deep.txt', [])?.dirs ?? []).map((d) => [d, true]))
    expect(rowsOf(listingsOf(files), expanded).rows.some((r) => r.path === 'lib/x/y/deep.txt')).toBe(true)
    expect(rowsOf(listingsOf(files)).rows.some((r) => r.path === 'lib/x/y/deep.txt')).toBe(false)
  })
})

describe('changesByDir（TK-610：目录上的改动标记）', () => {
  it('改动汇总到各层上级目录，删除数与冲突单独记', () => {
    const by = changesByDir([
      { path: 'a/b/x.ts', kind: 'M' },
      { path: 'a/gone.ts', kind: 'D' },
      { path: 'a/b/y.ts', kind: 'C' },
      { path: 'root.ts', kind: 'U' }
    ])
    expect(by.get('a')).toEqual({ count: 3, deleted: 1, conflict: true })
    expect(by.get('a/b')).toEqual({ count: 2, deleted: 0, conflict: true })
    expect(by.size).toBe(2)
    expect(dirChangesTitle({ count: 3, deleted: 1, conflict: false })).toBe('含 3 个未提交的改动（其中删除 1 个文件）')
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
  // src › main › controller（链）+ docs + 根下直接放的 README
  const files = ['src/main/controller/App.tsx', 'src/main/controller/util.ts', 'docs/guide.md', 'README.md']
  const has = (expanded: Record<string, boolean>, all?: 'open' | 'closed'): ((p: string) => boolean) => {
    const { rows } = rowsOf(listingsOf(files), expanded, all)
    return (p) => rows.some((r) => r.path === p)
  }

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

  it('单个覆盖叠加在整体默认值上', () => {
    expect(has({ docs: true }, 'closed')('docs/guide.md')).toBe(true)
    expect(has({ docs: true }, 'closed')('src/main/controller/App.tsx')).toBe(false)
    expect(has({ docs: false }, 'open')('docs/guide.md')).toBe(false)
    expect(has({ docs: false }, 'open')('src/main/controller/util.ts')).toBe(true)
  })

  it('整体收起只剩一级；整体展开全部可见；未设置时一级展开', () => {
    expect(rowsOf(listingsOf(files), {}, 'closed').rows.map((r) => r.path)).toEqual(['docs', 'src/main/controller', 'README.md'])
    for (const p of files) expect(has({}, 'open')(p)).toBe(true)
    expect(has({})('docs/guide.md')).toBe(true)
    expect(has({})('src/main/controller/App.tsx')).toBe(true)
  })

  it('读只有覆盖表的旧存储数据', () => {
    const s = mem({ [expandedKey('alpha')]: JSON.stringify({ docs: false }) })
    expect(loadAllDefault(s, 'alpha')).toBeUndefined()
    expect(has(loadExpandedFor(s, 'alpha'))('docs/guide.md')).toBe(false)
  })

  it('按项目隔离：alpha 的整体默认值不影响 beta', () => {
    const s = mem()
    saveAllDefault(s, 'alpha', 'closed')
    expect(loadAllDefault(s, 'beta')).toBeUndefined()
    expect(loadAllDefault(s, 'alpha')).toBe('closed')
  })
})


