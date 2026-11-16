import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ICON_CANDIDATE_LIMIT, IconFileCache, isInside, listIconCandidates, readIconFile, realIconFs, relativeInRepo, sanitizeSvg, type IconFileFs } from '../../../src/main/project/iconFile'

let root: string
let repo: string
let outside: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'icon-'))
  repo = join(root, 'repo')
  outside = join(root, 'outside')
  await mkdir(join(repo, 'resources'), { recursive: true })
  await mkdir(outside, { recursive: true })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const decode = (dataUrl: string): string => Buffer.from(dataUrl.split(',')[1], 'base64').toString('utf8')

describe('readIconFile：路径限定在仓库内', () => {
  it('读取仓库内的 png / svg，返回 data URL', async () => {
    await writeFile(join(repo, 'resources/icon.png'), PNG)
    await writeFile(join(repo, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>')
    const png = await readIconFile(repo, 'resources/icon.png')
    expect(png.ok && png.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    const svg = await readIconFile(repo, './logo.svg')
    expect(svg.ok && svg.dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
  })

  it('拒绝绝对路径、.. 越界、盘符与 UNC 路径', async () => {
    await writeFile(join(outside, 'x.png'), PNG)
    for (const bad of [join(outside, 'x.png'), '../outside/x.png', 'resources/../../outside/x.png', 'C:\\x.png', '\\\\host\\share\\x.png']) {
      const r = await readIconFile(repo, bad)
      expect(r.ok).toBe(false)
    }
  })

  it('拒绝指向仓库外的符号链接（文件符号链接与目录符号链接）', async () => {
    await writeFile(join(outside, 'secret.png'), PNG)
    await symlink(join(outside, 'secret.png'), join(repo, 'link.png'))
    await symlink(outside, join(repo, 'linkdir'))
    const a = await readIconFile(repo, 'link.png')
    expect(a).toMatchObject({ ok: false })
    expect(!a.ok && a.reason).toContain('仓库目录内')
    expect((await readIconFile(repo, 'linkdir/secret.png')).ok).toBe(false)
  })

  it('仓库内的符号链接（指向仓库内文件）允许', async () => {
    await writeFile(join(repo, 'resources/icon.png'), PNG)
    await symlink(join(repo, 'resources/icon.png'), join(repo, 'alias.png'))
    expect((await readIconFile(repo, 'alias.png')).ok).toBe(true)
  })

  it('格式白名单与大小上限；目录不是文件；不存在给出原因', async () => {
    await writeFile(join(repo, 'a.txt'), 'x')
    await writeFile(join(repo, 'big.png'), Buffer.alloc(2 * 1024 * 1024 + 1))
    await mkdir(join(repo, 'dir.png'))
    const bad = await readIconFile(repo, 'a.txt')
    expect(!bad.ok && bad.reason).toContain('不支持的格式')
    const big = await readIconFile(repo, 'big.png')
    expect(!big.ok && big.reason).toContain('文件过大')
    const dir = await readIconFile(repo, 'dir.png')
    expect(!dir.ok && dir.reason).toBe('不是普通文件')
    const missing = await readIconFile(repo, 'nope.png')
    expect(!missing.ok && missing.reason).toContain('文件不存在')
    const noRepo = await readIconFile(join(root, 'gone'), 'a.png')
    expect(!noRepo.ok && noRepo.reason).toContain('仓库目录不存在')
  })

  it('恰好 2MB 允许', async () => {
    await writeFile(join(repo, 'edge.png'), Buffer.alloc(2 * 1024 * 1024))
    expect((await readIconFile(repo, 'edge.png')).ok).toBe(true)
  })

  it('ico / icns 经 rasterize 转成 png；没有转换器或转换失败时给出原因', async () => {
    await writeFile(join(repo, 'a.ico'), Buffer.from('ico'))
    await writeFile(join(repo, 'b.icns'), Buffer.from('icns'))
    const r = await readIconFile(repo, 'a.ico', { rasterize: () => PNG })
    expect(r.ok && r.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect((await readIconFile(repo, 'b.icns', { rasterize: () => PNG })).ok).toBe(true)
    expect((await readIconFile(repo, 'a.ico')).ok).toBe(false)
    expect((await readIconFile(repo, 'a.ico', { rasterize: () => undefined })).ok).toBe(false)
  })

  it('SVG 经清理：去掉 script / 事件属性 / 外部引用；不是 svg 的内容被拒绝', async () => {
    await writeFile(join(repo, 'evil.svg'), '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><image href="http://evil.test/x.png"/><rect/></svg>')
    const r = await readIconFile(repo, 'evil.svg')
    expect(r.ok).toBe(true)
    const text = r.ok ? decode(r.dataUrl) : ''
    expect(text).not.toMatch(/script|onload|evil\.test|alert/i)
    expect(text).toContain('<rect/>')
    await writeFile(join(repo, 'fake.svg'), 'just text')
    const fake = await readIconFile(repo, 'fake.svg')
    expect(!fake.ok && fake.reason).toContain('不是有效的 SVG')
  })
})

describe('sanitizeSvg', () => {
  it('清除 script / foreignObject / 事件属性 / javascript: / 外部 href 与 url()；保留内部引用与 data 图片', () => {
    const s = sanitizeSvg(
      '<svg><foreignObject><div/></foreignObject><a href="javascript:alert(1)"><use xlink:href="#a"/><image href="data:image/png;base64,AAAA"/></a><rect fill="url(http://x.test/p)" style="@import url(x);"/><g onclick=\'x()\'/></svg>'
    )
    expect(s).not.toMatch(/foreignObject|javascript|onclick|x\.test|@import/i)
    expect(s).toContain('xlink:href="#a"')
    expect(s).toContain('href="data:image/png;base64,AAAA"')
  })
})

describe('isInside', () => {
  it('仓库内子路径为真；仓库自身、父目录、同级前缀相似目录为假', () => {
    expect(isInside('/r/repo', '/r/repo/a/b.png')).toBe(true)
    expect(isInside('/r/repo', '/r/repo')).toBe(false)
    expect(isInside('/r/repo', '/r/other/a.png')).toBe(false)
    expect(isInside('/r/repo', '/r/repo-evil/a.png')).toBe(false)
  })
})

describe('IconFileCache：按 mtime 缓存', () => {
  const counting = (): { fs: IconFileFs; reads: () => number } => {
    let n = 0
    return { fs: { ...realIconFs, readFile: (p) => (n++, realIconFs.readFile(p)) }, reads: () => n }
  }
  it('文件没变不重新读取；文件变了（mtime / 大小）刷新；文件删除回退并给出原因', async () => {
    const f = join(repo, 'icon.png')
    await writeFile(f, PNG)
    const c = counting()
    const cache = new IconFileCache({ fs: c.fs })
    const a = await cache.read(repo, 'icon.png')
    await cache.read(repo, 'icon.png')
    await cache.read(repo, 'icon.png')
    expect(c.reads()).toBe(1)
    await writeFile(f, Buffer.concat([PNG, Buffer.from('more')]))
    await utimes(f, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
    const b = await cache.read(repo, 'icon.png')
    expect(c.reads()).toBe(2)
    expect(b).not.toEqual(a)
    await rm(f)
    const gone = await cache.read(repo, 'icon.png')
    expect(gone).toMatchObject({ ok: false })
    expect(!gone.ok && gone.reason).toContain('文件不存在')
  })
  it('失败结果不缓存：修复后立即可用', async () => {
    const cache = new IconFileCache()
    expect((await cache.read(repo, 'later.png')).ok).toBe(false)
    await writeFile(join(repo, 'later.png'), PNG)
    expect((await cache.read(repo, 'later.png')).ok).toBe(true)
  })
})

describe('listIconCandidates', () => {
  it('根目录与 resources / assets / public / docs 下文件名含 icon / logo 的图片；浅层优先；跳过 node_modules / .git；深度 ≤ 3', async () => {
    await mkdir(join(repo, 'docs/img/deep/deeper'), { recursive: true })
    await mkdir(join(repo, 'node_modules/x'), { recursive: true })
    await mkdir(join(repo, 'src'), { recursive: true })
    for (const f of ['logo.png', 'resources/icon.png', 'resources/Icon-Dark.svg', 'docs/img/logo.webp', 'docs/img/deep/deeper/logo.png', 'node_modules/x/logo.png', 'src/logo.png', 'resources/readme.png', 'resources/icon.txt']) {
      await writeFile(join(repo, f), 'x')
    }
    expect(await listIconCandidates(repo)).toEqual(['logo.png', 'resources/Icon-Dark.svg', 'resources/icon.png', 'docs/img/logo.webp'])
  })
  it('最多 20 个', async () => {
    await mkdir(join(repo, 'assets'), { recursive: true })
    for (let i = 0; i < 30; i++) await writeFile(join(repo, 'assets', `logo-${String(i).padStart(2, '0')}.png`), 'x')
    expect(await listIconCandidates(repo)).toHaveLength(ICON_CANDIDATE_LIMIT)
  })
  it('仓库目录不存在时返回空', async () => {
    expect(await listIconCandidates(join(root, 'gone'))).toEqual([])
  })
})

describe('relativeInRepo：文件对话框选中的文件必须在仓库内', () => {
  it('仓库内：返回相对路径；仓库外 / 越界符号链接：拒绝；格式不支持：拒绝', async () => {
    await writeFile(join(repo, 'resources/icon.png'), PNG)
    await writeFile(join(outside, 'x.png'), PNG)
    await writeFile(join(repo, 'a.txt'), 'x')
    await symlink(join(outside, 'x.png'), join(repo, 'link.png'))
    expect(await relativeInRepo(repo, join(repo, 'resources/icon.png'))).toEqual({ path: 'resources/icon.png' })
    expect(await relativeInRepo(repo, join(outside, 'x.png'))).toMatchObject({ error: expect.stringContaining('不在项目仓库目录内') })
    expect(await relativeInRepo(repo, join(repo, 'link.png'))).toMatchObject({ error: expect.any(String) })
    expect(await relativeInRepo(repo, join(repo, 'a.txt'))).toMatchObject({ error: expect.stringContaining('不支持的格式') })
    expect(await relativeInRepo(repo, join(root, 'nope.png'))).toMatchObject({ error: expect.any(String) })
  })
})
