import { describe, expect, it } from 'vitest'
import { buildFileTree, expandedKey, fileTreeTarget, filterFiles, isActiveFile, loadExpandedFor, saveExpandedFor } from '../../src/renderer/fileTreeLogic'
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
