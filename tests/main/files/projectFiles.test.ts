import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkProjectFiles, previewProjectFile, projectFileBaseDir, resolveProjectFile } from '../../../src/main/files/projectFiles'

let root: string
let outside: string
beforeEach(async () => {
  const base = await mkdtemp(join(tmpdir(), 'pf-'))
  root = join(base, 'repo')
  outside = join(base, 'outside')
  await mkdir(join(root, 'docs'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(root, 'docs', 'a.md'), '# 标题\n正文')
  await writeFile(join(root, 'src.ts'), 'const a = 1\n')
  await writeFile(join(outside, 'secret.md'), 'secret')
})
afterEach(async () => {
  await rm(join(root, '..'), { recursive: true, force: true })
})

const deps = { lastCommit: async () => ({ hash: 'abc1234', subject: '改文档', date: '2026-01-01T00:00:00Z' }) }

describe('resolveProjectFile / checkProjectFiles', () => {
  it('集成目录内的真实文件存在；不存在的、目录、越界的不存在', async () => {
    expect((await resolveProjectFile(root, 'docs/a.md'))?.path).toBe('docs/a.md')
    expect(await resolveProjectFile(root, 'docs/none.md')).toBeNull()
    expect(await resolveProjectFile(root, 'docs')).toBeNull()
    expect(await resolveProjectFile(root, '../outside/secret.md')).toBeNull()
    expect(await resolveProjectFile(root, 'docs/../../outside/secret.md')).toBeNull()
    expect(await resolveProjectFile(root, join(outside, 'secret.md'))).toBeNull()
  })
  it('符号链接逃逸：指向目录外的文件 / 目录一律当作不存在；指向目录内的正常', async () => {
    await symlink(join(outside, 'secret.md'), join(root, 'link.md'))
    await symlink(outside, join(root, 'outdir'))
    await symlink(join(root, 'docs', 'a.md'), join(root, 'inner.md'))
    expect(await resolveProjectFile(root, 'link.md')).toBeNull()
    expect(await resolveProjectFile(root, 'outdir/secret.md')).toBeNull()
    expect((await resolveProjectFile(root, 'inner.md'))?.path).toBe('inner.md')
    expect(await previewProjectFile(root, 'link.md', deps)).toBeNull()
    expect(await projectFileBaseDir(root, 'outdir/secret.md')).toBeUndefined()
  })
  it('批量检查：返回每个路径是否存在，去重且有上限', async () => {
    const r = await checkProjectFiles(root, ['docs/a.md', 'src.ts', 'nope.md', 'docs/a.md', '../x.md'])
    expect(r).toEqual({ 'docs/a.md': true, 'src.ts': true, 'nope.md': false, '../x.md': false })
    const many = await checkProjectFiles(root, Array.from({ length: 300 }, (_, i) => `f${i}.md`))
    expect(Object.keys(many)).toHaveLength(200)
  })
})

describe('previewProjectFile', () => {
  it('md / 文本给全文并带最后提交；html 给预览地址；图片给 data URL', async () => {
    const md = await previewProjectFile(root, 'docs/a.md', deps)
    expect(md).toMatchObject({ path: 'docs/a.md', kind: 'md', text: '# 标题\n正文', lastCommit: { hash: 'abc1234' } })
    expect((await previewProjectFile(root, 'src.ts', deps))?.kind).toBe('text')
    await writeFile(join(root, 'p.html'), '<h1>x</h1>')
    const html = await previewProjectFile(root, 'p.html', { ...deps, htmlUrl: (p) => `u://${p}` })
    expect(html).toMatchObject({ kind: 'html', htmlUrl: 'u://p.html' })
    await writeFile(join(root, 'i.png'), Buffer.from([137, 80, 78, 71, 0, 1, 2]))
    const img = await previewProjectFile(root, 'i.png', deps)
    expect(img?.kind).toBe('image')
    expect(img?.imageUrl).toMatch(/^data:image\/png;base64,/)
  })
  it('二进制与超过 1MB 的文件只给基本信息', async () => {
    await writeFile(join(root, 'bin.dat'), Buffer.from([1, 2, 0, 3]))
    const bin = await previewProjectFile(root, 'bin.dat', deps)
    expect(bin).toMatchObject({ kind: 'binary', size: 4 })
    expect(bin?.text).toBeUndefined()
    await writeFile(join(root, 'big.txt'), 'a'.repeat(1024 * 1024 + 1))
    const big = await previewProjectFile(root, 'big.txt', deps)
    expect(big).toMatchObject({ kind: 'toolarge' })
    expect(big?.text).toBeUndefined()
  })
  it('lastCommit 取不到时不带该字段；不存在返回 null', async () => {
    const r = await previewProjectFile(root, 'src.ts', { lastCommit: async () => { throw new Error('no git') } })
    expect(r?.lastCommit).toBeUndefined()
    expect(await previewProjectFile(root, 'x.md', deps)).toBeNull()
  })
  it('项目文件的资源目录 = 主文件所在目录', async () => {
    expect(await projectFileBaseDir(root, 'docs/a.md')).toMatch(/docs$/)
  })
})

// ---------- repoTree（TK-32：右栏「文件」页的集成目录文件树） ----------
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { defaultGit, type GitRunner } from '../../../src/main/update/selfUpdate'
import { REPO_TREE_MAX_ENTRIES, repoTreeEntries } from '../../../src/main/files/projectFiles'

const execFileAsync = promisify(execFile)

describe('repoTreeEntries（注入假 git）', () => {
  const fake = (out: string): GitRunner => async () => out

  it('ls-files -z 输出解析：NUL 分隔、空段忽略、去前导 ./', async () => {
    const r = await repoTreeEntries('/repo', fake('./README.md\0docs/guide.md\0\0src/a.ts\0'))
    expect(r).toEqual({ files: ['README.md', 'docs/guide.md', 'src/a.ts'], truncated: false })
  })

  it('明确排除 .git / node_modules / .claude/worktrees 段（即使没被忽略）', async () => {
    const out = ['.git/hooks/x', 'node_modules/vite/index.js', '.claude/worktrees/w-1/src/a.ts', '.claude/settings.json', 'keep.md', 'a/node_modules/b'].join('\0')
    const r = await repoTreeEntries('/repo', fake(out))
    expect(r.files).toEqual(['.claude/settings.json', 'keep.md'])
  })

  it('超过条目上限：截断并标 truncated', async () => {
    const out = Array.from({ length: REPO_TREE_MAX_ENTRIES + 5 }, (_, i) => `f${i}.md`).join('\0')
    const r = await repoTreeEntries('/repo', fake(out))
    expect(r.files).toHaveLength(REPO_TREE_MAX_ENTRIES)
    expect(r.truncated).toBe(true)
  })

  it('git 失败向上抛（界面显示错误与重试）', async () => {
    await expect(repoTreeEntries('/repo', async () => { throw new Error('not a git repository') })).rejects.toThrow('not a git repository')
  })
})

describe('repoTreeEntries（真实 git）', () => {
  it('临时仓库：已跟踪 + 未跟踪未忽略的列出，被忽略的不列，子目录正常', async () => {
    const base = await mkdtemp(join(tmpdir(), 'pf-tree-'))
    const repo = join(base, 'repo')
    await mkdir(join(repo, 'docs'), { recursive: true })
    await execFileAsync('git', ['init', '-q'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.email', 't@example.invalid'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 't'], { cwd: repo })
    await writeFile(join(repo, 'README.md'), '# 仓库\n')
    await writeFile(join(repo, 'docs', 'guide.md'), '# 指南\n')
    await execFileAsync('git', ['add', '.'], { cwd: repo })
    await execFileAsync('git', ['commit', '-qm', 'init'], { cwd: repo })
    await writeFile(join(repo, 'untracked.txt'), '新文件\n')
    await writeFile(join(repo, '.gitignore'), 'ignored.log\n')
    await writeFile(join(repo, 'ignored.log'), 'x\n')
    try {
      const r = await repoTreeEntries(repo, defaultGit)
      expect(r.truncated).toBe(false)
      // ls-files 的输出顺序是索引序 + others，不保证全表字典序：比较排序后的结果
      expect([...r.files].sort()).toEqual(['.gitignore', 'README.md', 'docs/guide.md', 'untracked.txt'])
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  }, REAL_PROCESS_TIMEOUT_MS)
})
