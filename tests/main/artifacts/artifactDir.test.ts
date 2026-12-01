import { mkdir, mkdtemp, realpath, rm, symlink, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureArtifactDir, inspectArtifactDir } from '../../../src/main/artifacts/artifactDir'

/** Artifact 目录自动创建（TK-351）：只能是集成目录里的相对子目录；符号链接不能逃出仓库；失败时不留下新建的目录。 */

let root: string
let repo: string
let outside: string

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false)

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'artifact-dir-')))
  repo = join(root, 'repo')
  outside = join(root, 'outside')
  await mkdir(join(repo, '.git'), { recursive: true })
  await mkdir(outside, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('ensureArtifactDir：自动创建', () => {
  it('目录不存在时创建（含多级目录），不写占位文件', async () => {
    const r = await ensureArtifactDir(repo, 'docs/artifacts/notes')
    expect(r).toMatchObject({ ok: true, exists: false, path: 'docs/artifacts/notes' })
    expect(await exists(join(repo, 'docs', 'artifacts', 'notes'))).toBe(true)
  })

  it('目录已存在时不报错，也不创建', async () => {
    await mkdir(join(repo, 'docs'), { recursive: true })
    const r = await ensureArtifactDir(repo, 'docs')
    expect(r).toMatchObject({ ok: true, exists: true, path: 'docs' })
  })

  it('路径上已有的文件阻止创建：目标已是文件时拒绝', async () => {
    await writeFile(join(repo, 'README.md'), 'x')
    const r = await ensureArtifactDir(repo, 'README.md')
    expect(r.ok).toBe(false)
  })

  it('路径中间一级是文件时拒绝，且不创建其余目录', async () => {
    await writeFile(join(repo, 'notes'), 'x')
    const r = await ensureArtifactDir(repo, 'notes/sub/deep')
    expect(r.ok).toBe(false)
    expect(await exists(join(repo, 'notes', 'sub'))).toBe(false)
  })

  it('rollback 只删除本次新建的目录，已存在的目录保留', async () => {
    await mkdir(join(repo, 'a'))
    const r = await ensureArtifactDir(repo, 'a/b/c')
    if (!r.ok) throw new Error(r.error)
    expect(await exists(join(repo, 'a', 'b', 'c'))).toBe(true)
    await r.rollback()
    expect(await exists(join(repo, 'a', 'b'))).toBe(false)
    expect(await exists(join(repo, 'a'))).toBe(true)
  })
})

describe('ensureArtifactDir：拒绝的路径不创建任何目录', () => {
  it.each([
    ['绝对路径', '/etc/artifacts'],
    ['含 ..', 'docs/../../outside'],
    ['仓库根目录（空或 .）', '.'],
    ['.git 里', '.git/artifacts'],
    ['空串', '']
  ])('%s', async (_label, dir) => {
    const r = await ensureArtifactDir(repo, dir)
    expect(r.ok).toBe(false)
    expect(await exists(join(repo, '.git', 'artifacts'))).toBe(false)
  })

  it('符号链接指向仓库外：拒绝，且不在仓库外创建目录', async () => {
    await symlink(outside, join(repo, 'link'))
    const r = await ensureArtifactDir(repo, 'link/new')
    expect(r.ok).toBe(false)
    expect(await exists(join(outside, 'new'))).toBe(false)
  })

  it('符号链接指向 .git：拒绝', async () => {
    await symlink(join(repo, '.git'), join(repo, 'gitlink'))
    const r = await ensureArtifactDir(repo, 'gitlink/hooks')
    expect(r.ok).toBe(false)
    // 拒绝后 .git 里不能留下新建的目录
    expect(await exists(join(repo, '.git', 'hooks'))).toBe(false)
  })

  it('符号链接指向仓库内的子目录：允许', async () => {
    await mkdir(join(repo, 'docs'))
    await symlink(join(repo, 'docs'), join(repo, 'alias'))
    const r = await ensureArtifactDir(repo, 'alias')
    expect(r).toMatchObject({ ok: true, exists: true })
  })
})

describe('inspectArtifactDir：只检查不创建', () => {
  it('目录不存在时返回 ok 且 exists=false，但不创建', async () => {
    const r = await inspectArtifactDir(repo, 'docs/new')
    expect(r).toEqual({ ok: true, exists: false, path: 'docs/new' })
    expect(await exists(join(repo, 'docs'))).toBe(false)
  })

  it('符号链接指向仓库外：返回错误', async () => {
    await symlink(outside, join(repo, 'link'))
    const r = await inspectArtifactDir(repo, 'link/new')
    expect(r.ok).toBe(false)
  })

  it('路径是文件：返回错误', async () => {
    await writeFile(join(repo, 'f.md'), 'x')
    const r = await inspectArtifactDir(repo, 'f.md')
    expect(r.ok).toBe(false)
  })

  it('非法路径：返回规范化的错误原因', async () => {
    const r = await inspectArtifactDir(repo, '/abs')
    expect(r).toEqual({ ok: false, error: 'Artifact 目录必须是仓库内的相对路径（如 docs/artifacts）' })
  })
})
