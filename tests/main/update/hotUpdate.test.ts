import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearOverlays,
  decideHotUpdate,
  effectiveCommit,
  onlyVersionChanged,
  overlayDirFor,
  overlayRoot,
  overlayTmpDir,
  publishOverlay,
  readOverlayState,
  resolveOverlay,
  versionOf
} from '../../../src/main/update/hotUpdate'

const pkg = (over: Record<string, unknown> = {}): string => JSON.stringify({ name: 'flagship', version: '0.5.0', dependencies: { react: '^19.0.0' }, ...over }, null, 2)

describe('decideHotUpdate：能否热更新', () => {
  it('只改 src/renderer/**：热更新（版本号取新 package.json）', () => {
    expect(decideHotUpdate({ files: ['src/renderer/App.tsx', 'src/renderer/components/Sidebar.tsx'], newPackageJson: pkg() })).toEqual({ hot: true, version: '0.5.0' })
  })
  it('renderer + package.json 只改版本号：热更新，版本号为新版本', () => {
    expect(decideHotUpdate({ files: ['package.json', 'src/renderer/a.ts'], oldPackageJson: pkg(), newPackageJson: pkg({ version: '0.5.1' }) })).toEqual({ hot: true, version: '0.5.1' })
    // 只有 package.json 且只改版本号（发布的版本号提交）
    expect(decideHotUpdate({ files: ['package.json'], oldPackageJson: pkg(), newPackageJson: pkg({ version: '0.5.1' }) })).toEqual({ hot: true, version: '0.5.1' })
  })
  it('改了 src/shared：完整安装，原因里写明区域', () => {
    expect(decideHotUpdate({ files: ['src/renderer/a.ts', 'src/shared/types.ts'], newPackageJson: pkg() })).toEqual({ hot: false, reason: '含 src/shared 改动' })
  })
  it('改了 src/main：完整安装', () => {
    expect(decideHotUpdate({ files: ['src/main/index.ts'], newPackageJson: pkg() })).toEqual({ hot: false, reason: '含 src/main 改动' })
    // workspace 包（D-108）：界面也依赖它，改了就走完整安装，原因写明是哪个包
    expect(decideHotUpdate({ files: ['src/renderer/a.ts', 'packages/board-core/src/blocked.ts'], newPackageJson: pkg() })).toEqual({ hot: false, reason: '含 packages/board-core 改动' })
    expect(decideHotUpdate({ files: ['src/main/a.ts', 'src/preload/index.ts', 'docs/x.md', 'scripts/a.sh', 'tests/a.ts'] }).hot).toBe(false)
  })
  it('原因最多列 3 个区域', () => {
    const d = decideHotUpdate({ files: ['src/main/a.ts', 'src/shared/a.ts', 'src/preload/a.ts', 'docs/a.md'] })
    expect(d).toEqual({ hot: false, reason: '含 docs、src/main、src/preload 等 改动' })
  })
  it('package.json 改了依赖（不止版本号）：完整安装', () => {
    expect(decideHotUpdate({ files: ['package.json', 'src/renderer/a.ts'], oldPackageJson: pkg(), newPackageJson: pkg({ version: '0.5.1', dependencies: { react: '^19.1.0' } }) })).toEqual({
      hot: false,
      reason: 'package.json 改动不止版本号'
    })
  })
  it('package.json 改了但读不到新旧内容 / 内容损坏：完整安装', () => {
    expect(decideHotUpdate({ files: ['package.json'] }).hot).toBe(false)
    expect(decideHotUpdate({ files: ['package.json'], oldPackageJson: '{', newPackageJson: pkg() }).hot).toBe(false)
  })
  it('没有任何文件改动：完整安装（无法判定）', () => {
    expect(decideHotUpdate({ files: [] }).hot).toBe(false)
  })
})

describe('onlyVersionChanged / versionOf', () => {
  it('忽略 version 与键顺序', () => {
    expect(onlyVersionChanged(pkg(), pkg({ version: '9.9.9' }))).toBe(true)
    expect(onlyVersionChanged('{"a":1,"b":{"x":1,"y":2},"version":"1"}', '{"version":"2","b":{"y":2,"x":1},"a":1}')).toBe(true)
    expect(onlyVersionChanged(pkg(), pkg({ scripts: { a: 'b' } }))).toBe(false)
  })
  it('versionOf：取不到返回 undefined', () => {
    expect(versionOf(pkg())).toBe('0.5.0')
    expect(versionOf('{}')).toBeUndefined()
    expect(versionOf('not json')).toBeUndefined()
  })
})

describe('overlay 记录与选择', () => {
  let dir: string
  const BASE = 'a'.repeat(40)
  const C1 = 'b'.repeat(40)
  const C2 = 'c'.repeat(40)
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fs-overlay-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  const build = async (commit: string, withIndex = true): Promise<string> => {
    const tmp = overlayTmpDir(dir, commit)
    await mkdir(tmp, { recursive: true })
    if (withIndex) await writeFile(join(tmp, 'index.html'), '<html></html>')
    return tmp
  }

  it('没有记录：没有 overlay，有效提交 = app 构建提交', () => {
    expect(readOverlayState(dir)).toBeUndefined()
    expect(resolveOverlay(dir, BASE)).toBeUndefined()
    expect(effectiveCommit(dir, BASE)).toBe(BASE)
  })

  it('发布后：基于当前构建的 overlay 有效，有效提交 = overlay 提交；目录里有 index.html', async () => {
    await publishOverlay(dir, await build(C1), { base: BASE, commit: C1, version: '0.5.1', at: 't' })
    expect(resolveOverlay(dir, BASE)).toEqual({ base: BASE, commit: C1, version: '0.5.1', at: 't', dir: overlayDirFor(dir, C1) })
    expect(effectiveCommit(dir, BASE)).toBe(C1)
  })

  it('基于别的构建（完整安装后）：作废，回退到 app 自带的界面', async () => {
    await publishOverlay(dir, await build(C1), { base: BASE, commit: C1, version: '0.5.1', at: 't' })
    expect(resolveOverlay(dir, 'd'.repeat(40))).toBeUndefined()
    expect(effectiveCommit(dir, 'd'.repeat(40))).toBe('d'.repeat(40))
  })

  it('目录缺失 index.html（被删 / 不完整）：回退', async () => {
    await publishOverlay(dir, await build(C1, false), { base: BASE, commit: C1, version: '0.5.1', at: 't' })
    expect(resolveOverlay(dir, BASE)).toBeUndefined()
    expect(effectiveCommit(dir, BASE)).toBe(BASE)
  })

  it('构建提交未知：不使用 overlay', async () => {
    await publishOverlay(dir, await build(C1), { base: 'unknown', commit: C1, version: '0.5.1', at: 't' })
    expect(resolveOverlay(dir, 'unknown')).toBeUndefined()
  })

  it('记录损坏：当作没有 overlay', async () => {
    await mkdir(overlayRoot(dir), { recursive: true })
    await writeFile(join(overlayRoot(dir), 'current.json'), '{ nope')
    expect(readOverlayState(dir)).toBeUndefined()
    await writeFile(join(overlayRoot(dir), 'current.json'), JSON.stringify({ base: BASE }))
    expect(readOverlayState(dir)).toBeUndefined()
  })

  it('再发布一个新提交：旧提交的目录被清掉，只剩记录和新目录', async () => {
    await publishOverlay(dir, await build(C1), { base: BASE, commit: C1, version: '0.5.1', at: 't' })
    await publishOverlay(dir, await build(C2), { base: BASE, commit: C2, version: '0.5.2', at: 't2' })
    expect((await readdir(overlayRoot(dir))).sort()).toEqual(['current.json', C2].sort())
    expect(effectiveCommit(dir, BASE)).toBe(C2)
  })

  it('clearOverlays：全部清除（完整安装成功后）', async () => {
    await publishOverlay(dir, await build(C1), { base: BASE, commit: C1, version: '0.5.1', at: 't' })
    await clearOverlays(dir)
    expect(resolveOverlay(dir, BASE)).toBeUndefined()
    await clearOverlays(dir) // 没有也不报错
  })
})
