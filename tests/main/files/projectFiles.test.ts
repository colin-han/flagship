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
