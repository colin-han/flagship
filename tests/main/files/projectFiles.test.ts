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
  it('主工作目录内的真实文件存在；不存在的、目录、越界的不存在', async () => {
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
  it('图片新格式（D-7）：bmp / avif 内联显示', async () => {
    await writeFile(join(root, 'a.bmp'), Buffer.from('BM', 'ascii'))
    expect((await previewProjectFile(root, 'a.bmp', deps))?.imageUrl).toMatch(/^data:image\/bmp;base64,/)
    await writeFile(join(root, 'b.AVIF'), Buffer.from([0, 0, 0, 1]))
    expect((await previewProjectFile(root, 'b.AVIF', deps))?.imageUrl).toMatch(/^data:image\/avif;base64,/)
  })
  it('二进制与超过上限的文件只给基本信息和原因；图片上限 10MB，其余 1MB', async () => {
    await writeFile(join(root, 'bin.dat'), Buffer.from([1, 2, 0, 3]))
    const bin = await previewProjectFile(root, 'bin.dat', deps)
    // 有 NUL 就说 NUL（二进制文件），即使它前面还有别的控制字符
    expect(bin).toMatchObject({ kind: 'binary', size: 4, reason: '文件含不可见字符（含 NUL 字符（二进制文件）），不提供预览' })
    expect(bin?.text).toBeUndefined()
    await writeFile(join(root, 'big.txt'), 'a'.repeat(1024 * 1024 + 1))
    const big = await previewProjectFile(root, 'big.txt', deps)
    expect(big).toMatchObject({ kind: 'toolarge', reason: '文件 1 MB，超过文本预览上限 1 MB' })
    expect(big?.text).toBeUndefined()
    await writeFile(join(root, 'big.md'), 'a'.repeat(1024 * 1024 + 1))
    expect((await previewProjectFile(root, 'big.md', deps))?.kind).toBe('toolarge')
    // 图片：1MB 以上照常内联，超过 10MB 才只给信息
    await writeFile(join(root, 'ok.png'), Buffer.alloc(2 * 1024 * 1024, 1))
    expect((await previewProjectFile(root, 'ok.png', deps))?.kind).toBe('image')
    await writeFile(join(root, 'big.png'), Buffer.alloc(10 * 1024 * 1024 + 1, 1))
    const bigPng = await previewProjectFile(root, 'big.png', deps)
    expect(bigPng).toMatchObject({ kind: 'toolarge', reason: '图片 10 MB，超过图片预览上限 10 MB' })
    expect(bigPng?.imageUrl).toBeUndefined()
  })
  it('不可见字符检查（D-7）：整个文件都查，md / html / 文本命中后都算 binary；BOM、中文、emoji、制表 / 换行 / 回车 / 换页不算', async () => {
    const at = async (name: string, data: Buffer): Promise<ReturnType<typeof previewProjectFile>> => {
      await writeFile(join(root, name), data)
      return previewProjectFile(root, name, deps)
    }
    // NUL 不在开头的 8KB 里：以前只看前 8KB，现在整个文件都查
    const lateNul = await at('late.ts', Buffer.concat([Buffer.from('a'.repeat(9000)), Buffer.from([0, 0x61])]))
    expect(lateNul).toMatchObject({ kind: 'binary', reason: '文件含不可见字符（含 NUL 字符（二进制文件）），不提供预览' })
    expect((await at('ctl.md', Buffer.from('# 标题\n\u0001')))?.kind).toBe('binary')
    expect((await at('del.html', Buffer.from('<p>x</p>\u007f')))?.kind).toBe('binary')
    expect((await at('c1.ts', Buffer.from('a\u009fb')))?.kind).toBe('binary')
    expect((await at('utf16.txt', Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00])))?.reason).toBe('文件含不可见字符（含 NUL 字符（二进制文件）），不提供预览')
    expect((await at('utf16c.txt', Buffer.from([0xff, 0xfe, 0x4e, 0x2d])))?.reason).toBe('文件含不可见字符（不是合法的 UTF-8 文本），不提供预览')
    expect((await at('ctrl.json', Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x20, 0x31, 0x1f, 0x7d])))?.reason).toBe('文件含不可见字符（含控制字符（U+001F）），不提供预览')
    // 正常文本
    const bom = await at('bom.md', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# 标题\n正文')]))
    expect(bom).toMatchObject({ kind: 'md', text: '# 标题\n正文' }) // 开头的 BOM 去掉
    const plain = await at('plain.ts', Buffer.from('const a = `中文 😀`\r\n\texport {}\f\n'))
    expect(plain).toMatchObject({ kind: 'text', text: 'const a = `中文 😀`\r\n\texport {}\f\n' }) // 换行原样
    // 没有扩展名的文件（不在常见文件名列表里）也能预览
    expect(await at('noext', Buffer.from('all:\n\techo\n'))).toMatchObject({ kind: 'text', text: 'all:\n\techo\n' })
    expect(await at('empty.txt', Buffer.alloc(0))).toMatchObject({ kind: 'text', text: '' })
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

// ---------- repoTree（TK-32：右栏「文件」页的主工作目录文件树） ----------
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
