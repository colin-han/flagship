import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect } from 'vitest'
import { both, it } from '../../helpers/realGit'
import { ignoredPaths, listDirs, parseStatusZ, treeStatus } from '../../../src/main/files/fileTreeFs'
import { resolveProjectFile } from '../../../src/main/files/projectFiles'
import { subRepoOf, subRepoTree } from '../../../src/main/files/subRepos'
import { defaultGit } from '../../../src/main/update/selfUpdate'
import type { DirEntry } from '../../../src/shared/fileRefs'

describe('parseStatusZ（TK-610）', () => {
  it('各种状态归到一个字母；重命名跳过原路径；嵌套仓库目录不算', () => {
    const out = [' M a', 'A  b', '?? c', 'R  new', 'old', 'UU d', ' D e', 'AM f', '?? sub/', ''].join('\0')
    expect(parseStatusZ(out, 'p/')).toEqual([
      { path: 'p/a', kind: 'M' },
      { path: 'p/b', kind: 'A' },
      { path: 'p/c', kind: 'U' },
      { path: 'p/new', kind: 'R' },
      { path: 'p/d', kind: 'C' },
      { path: 'p/e', kind: 'D' },
      { path: 'p/f', kind: 'A' }
    ])
  })
})

describe('按磁盘列目录与子仓库（TK-610）', () => {
  let base: string
  let root: string
  const put = async (path: string, text = 'x\n'): Promise<void> => {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  const git = (dir: string, ...args: string[]): Promise<string> => defaultGit(join(root, dir), ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args])
  const commitAll = async (dir: string): Promise<void> => {
    await git(dir, 'init', '-q', '-b', 'main')
    await git(dir, 'add', '-A')
    await git(dir, 'commit', '-q', '-m', 'init')
  }

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'flagship-tree-'))
    root = join(base, 'repo')
    await put('.gitignore', 'backend/\nnode_modules/\n*.log\n')
    await put('README.md')
    await put('gone.md')
    await commitAll('.')
    await put('backend/api/.gitignore', 'out.txt\n')
    await put('backend/api/main.ts')
    await commitAll('backend/api')
    await put('backend/api/out.txt')
    await put('backend/api/main.ts', 'changed\n')
    await put('backend/notes.txt')
    await put('node_modules/pkg/index.js')
    await put('debug.log')
    await put('new.md')
    await unlink(join(root, 'gone.md'))
  })
  afterEach(async () => {
    await rm(base, { recursive: true, force: true })
  })

  const byName = (entries: readonly DirEntry[] | undefined): Record<string, DirEntry> => Object.fromEntries((entries ?? []).map((e) => [e.name, e]))

  both('目录内容与磁盘一致（除 .git）；忽略标记不落在子仓库及其上级目录上', async () => {
    const [top, backend, api] = await listDirs(root, ['', 'backend', 'backend/api'])
    const t = byName(top?.entries)
    expect(Object.keys(t).sort()).toEqual(['.gitignore', 'README.md', 'backend', 'debug.log', 'new.md', 'node_modules'])
    expect(t['backend']?.ignored).toBeUndefined()
    expect(t['node_modules']?.ignored).toBe(true)
    expect(t['debug.log']?.ignored).toBe(true)
    expect(t['new.md']?.ignored).toBeUndefined()
    const b = byName(backend?.entries)
    expect(b['api']).toMatchObject({ dir: true, repo: true })
    expect(b['api']?.ignored).toBeUndefined()
    expect(b['notes.txt']?.ignored).toBe(true)
    const a = byName(api?.entries)
    expect(Object.keys(a).sort()).toEqual(['.gitignore', 'main.ts', 'out.txt'])
    expect(a['out.txt']?.ignored).toBe(true)
    expect(a['main.ts']?.ignored).toBeUndefined()
  })

  both('状态：主仓库与子仓库各查各的，路径都相对主工作目录', async () => {
    const s = await treeStatus(root)
    expect(s.repos).toEqual([{ path: 'backend/api', branch: 'main' }])
    expect(s.errors).toEqual([])
    expect(s.changes.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'backend/api/main.ts', kind: 'M' },
      { path: 'gone.md', kind: 'D' },
      { path: 'new.md', kind: 'U' }
    ])
  })

  it('子仓库的文件列表带前缀、按自己的忽略规则；不认扫描不到的目录', async () => {
    expect((await subRepoTree(root, 'backend/api', defaultGit)).files.sort()).toEqual(['backend/api/.gitignore', 'backend/api/main.ts'])
    await expect(subRepoTree(root, 'backend', defaultGit)).rejects.toThrow('子仓库不存在')
    expect(await subRepoOf(root, 'backend/api/src/x.ts')).toBe('backend/api')
    expect(await subRepoOf(root, 'backend/notes.txt')).toBeUndefined()
  })

  it('越界的路径与符号链接读不到；`.git` 里的内容读不到', async () => {
    await writeFile(join(base, 'secret.txt'), 'x')
    await symlink(base, join(root, 'out-link'))
    const [top, ...bad] = await listDirs(root, ['', '..', 'out-link', '.git', '/etc'])
    expect(byName(top?.entries)['out-link']).toEqual({ name: 'out-link', dir: false, link: 'outside' })
    for (const l of bad) {
      expect(l.entries).toBeUndefined()
      expect(l.error).toBeDefined()
    }
    expect(await resolveProjectFile(root, 'out-link/secret.txt')).toBeNull()
    expect(await resolveProjectFile(root, '.git/config')).toBeNull()
  })

  it('一个子仓库的 .git 损坏时只有它的状态失败', async () => {
    await mkdir(join(root, 'broken/.git'), { recursive: true })
    const s = await treeStatus(root)
    expect(s.errors.map((e) => e.repo)).toEqual(['broken'])
    expect(s.changes.length).toBeGreaterThan(0)
  })
})

describe('忽略查询两步（TK-611）', () => {
  let base: string
  let root: string
  const git = (...args: string[]): Promise<string> => defaultGit(root, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args])

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'flagship-ignore-'))
    root = join(base, 'repo')
    await mkdir(join(root, 'out'), { recursive: true })
    await mkdir(join(root, 'd'), { recursive: true })
    await writeFile(join(root, '.gitignore'), 'out/\n*.log\n')
    await writeFile(join(root, 'out', 'x'), 'x\n')
    await writeFile(join(root, 'a.txt'), 'x\n')
    await git('init', '-q', '-b', 'main')
    await git('add', '-A')
    await git('add', '-f', 'out/x')
    await git('commit', '-q', '-m', 'init')
    await writeFile(join(root, 'd', 'e.log'), 'x\n')
  })
  afterEach(async () => {
    await rm(base, { recursive: true, force: true })
  })

  both('已跟踪但匹配规则的文件不算忽略；未跟踪且匹配的算；没有命中的也不报', async () => {
    expect([...(await ignoredPaths(root, ['out/x', 'd/e.log', 'a.txt']))]).toEqual(['d/e.log'])
    expect([...(await ignoredPaths(root, ['out']))]).toEqual(['out'])
    expect([...(await ignoredPaths(root, ['a.txt']))]).toEqual([])
    expect([...(await ignoredPaths(root, []))]).toEqual([])
  })
})
