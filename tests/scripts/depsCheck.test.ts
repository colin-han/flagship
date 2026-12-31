import { describe, expect, it } from 'vitest'
import { checkDependencies, dependencyFingerprint, depsRootFor, RECORD_NAME, type DepsFs } from '../../scripts/deps-check-lib.mjs'

/**
 * 合并检查前的依赖核对（TK-720）：内存里的假文件系统与假的 `yarn install`，不写真实磁盘，不启动进程。
 * 路径都是占位的 /repo。
 */

const ROOT = '/repo'
const LOCK = `${ROOT}/yarn.lock`
const PKG = `${ROOT}/package.json`
const PATCH = `${ROOT}/patches/mermaid.patch`
const INTEGRITY = `${ROOT}/node_modules/.yarn-state.yml`
const RECORD = `${ROOT}/node_modules/${RECORD_NAME}`

interface World {
  files: Map<string, string>
  mtimes: Map<string, number>
}

/** 假文件系统：文件内容与修改时间都放在 world 里，读不到时抛错（与真实 fs 一致） */
function fakeFs(world: World): DepsFs {
  const missing = (p: string): Error => Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
  return {
    readFile: async (p) => {
      const v = world.files.get(p)
      if (v === undefined) throw missing(p)
      return v
    },
    readdir: async (dir) => {
      const prefix = `${dir}/`
      const names = [...world.files.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/')).map((k) => k.slice(prefix.length))
      if (names.length === 0) throw missing(dir)
      return names
    },
    stat: async (p) => {
      const t = world.mtimes.get(p)
      if (t === undefined) throw missing(p)
      return { mtimeMs: t }
    },
    writeFile: async (p, s) => {
      world.files.set(p, s)
    }
  }
}

/** 一份已经装好、记录一致的依赖：yarn.lock、package.json、补丁都有，node_modules 有安装记录 */
async function installedWorld(): Promise<World> {
  const world: World = {
    files: new Map([
      [LOCK, 'lock v1\n'],
      [PKG, '{"name":"demo"}\n'],
      [PATCH, 'patch v1\n']
    ]),
    mtimes: new Map([[INTEGRITY, 1000]])
  }
  const fp = await dependencyFingerprint(ROOT, fakeFs(world))
  world.files.set(RECORD, JSON.stringify({ fingerprint: fp, integrity: 1000 }))
  return world
}

/** 假的安装命令：成功时更新 .yarn-state.yml 的修改时间（真实的 yarn install 也会这样） */
function fakeInstall(world: World, result: { ok: boolean; output: string } = { ok: true, output: '' }) {
  const calls: number[] = []
  return {
    calls,
    install: async () => {
      calls.push(calls.length + 1)
      if (result.ok) world.mtimes.set(INTEGRITY, 2000 + calls.length)
      return result
    }
  }
}

describe('依赖核对（TK-720）', () => {
  it('依赖与记录一致：不安装，直接继续', async () => {
    const world = await installedWorld()
    const { calls, install } = fakeInstall(world)
    expect(await checkDependencies(ROOT, { install, fs: fakeFs(world) })).toEqual({ ok: true, installed: false })
    expect(calls).toEqual([])
  })

  it('yarn.lock 变了：安装，并把新指纹写进记录', async () => {
    const world = await installedWorld()
    world.files.set(LOCK, 'lock v2\n')
    const { calls, install } = fakeInstall(world)
    const r = await checkDependencies(ROOT, { install, fs: fakeFs(world) })
    expect(r).toEqual({ ok: true, installed: true, reason: '依赖与 yarn.lock / package.json / .yarnrc.yml / patches/ 不一致' })
    expect(calls).toHaveLength(1)
    // 再核对一次：已一致，不再安装
    expect(await checkDependencies(ROOT, { install, fs: fakeFs(world) })).toEqual({ ok: true, installed: false })
    expect(calls).toHaveLength(1)
  })

  it('补丁变了（yarn.lock 没变）：也要安装', async () => {
    const world = await installedWorld()
    world.files.set(PATCH, 'patch v2\n')
    const { calls, install } = fakeInstall(world)
    expect(await checkDependencies(ROOT, { install, fs: fakeFs(world) })).toMatchObject({ installed: true })
    expect(calls).toHaveLength(1)
  })

  it('补丁被删掉：也算变了，要安装', async () => {
    const world = await installedWorld()
    world.files.delete(PATCH)
    const { calls, install } = fakeInstall(world)
    expect(await checkDependencies(ROOT, { install, fs: fakeFs(world) })).toMatchObject({ installed: true })
    expect(calls).toHaveLength(1)
  })

  it('没有安装记录（从没装过，或装的是旧版本的脚本）：安装', async () => {
    const world = await installedWorld()
    world.files.delete(RECORD)
    const { calls, install } = fakeInstall(world)
    expect(await checkDependencies(ROOT, { install, fs: fakeFs(world) })).toEqual({ ok: true, installed: true, reason: '还没有安装记录' })
    expect(calls).toHaveLength(1)
  })

  it('记录之后有人手动 yarn install 过（安装状态文件的时间变了）：安装', async () => {
    const world = await installedWorld()
    world.mtimes.set(INTEGRITY, 5000)
    const { calls, install } = fakeInstall(world)
    expect(await checkDependencies(ROOT, { install, fs: fakeFs(world) })).toEqual({ ok: true, installed: true, reason: '依赖在上次记录之后又被改动过' })
    expect(calls).toHaveLength(1)
  })

  it('只有修改时间变了、内容没变（切分支、克隆）：不安装', async () => {
    const world = await installedWorld()
    world.mtimes.set(LOCK, 9999) // 源文件的时间不参与判断
    const { calls, install } = fakeInstall(world)
    expect(await checkDependencies(ROOT, { install, fs: fakeFs(world) })).toEqual({ ok: true, installed: false })
    expect(calls).toEqual([])
  })

  it('克隆来的 node_modules 带着主工作目录的记录：指纹相同就不安装', async () => {
    const world = await installedWorld()
    // 模拟 clonefile：记录与安装状态文件的时间原样保留，源文件本身换了时间
    world.mtimes.set(PKG, 42)
    const { calls, install } = fakeInstall(world)
    expect(await checkDependencies(ROOT, { install, fs: fakeFs(world) })).toMatchObject({ installed: false })
    expect(calls).toEqual([])
  })

  it('安装失败：停下（ok 为 false，写明原因和输出），不写记录', async () => {
    const world = await installedWorld()
    world.files.set(LOCK, 'lock v3\n')
    const before = world.files.get(RECORD)
    const { install } = fakeInstall(world, { ok: false, output: 'network error' })
    const r = await checkDependencies(ROOT, { install, fs: fakeFs(world) })
    expect(r).toEqual({ ok: false, reason: '依赖与 yarn.lock / package.json / .yarnrc.yml / patches/ 不一致', output: 'network error' })
    expect(world.files.get(RECORD)).toBe(before)
  })

  it('安装失败后，下次核对仍然要安装（不会误以为已经一致）', async () => {
    const world = await installedWorld()
    world.files.set(LOCK, 'lock v3\n')
    const failed = fakeInstall(world, { ok: false, output: 'x' })
    await checkDependencies(ROOT, { install: failed.install, fs: fakeFs(world) })
    const next = fakeInstall(world)
    expect(await checkDependencies(ROOT, { install: next.install, fs: fakeFs(world) })).toMatchObject({ installed: true })
    expect(next.calls).toHaveLength(1)
  })

  it('.yarnrc.yml 变了（yarn.lock 没变）：也要安装（TK-722）', async () => {
    const world = await installedWorld()
    world.files.set(`${ROOT}/.yarnrc.yml`, 'nodeLinker: node-modules\n')
    const { calls, install } = fakeInstall(world)
    expect(await checkDependencies(ROOT, { install, fs: fakeFs(world) })).toMatchObject({ installed: true })
    expect(calls).toHaveLength(1)
  })

  it('写安装记录失败：打印一行警告（写的是哪个文件、原因），检查结果仍是安装成功（TK-722）', async () => {
    const world = await installedWorld()
    world.files.set(LOCK, 'lock v4\n')
    const { install, calls } = fakeInstall(world)
    const base = fakeFs(world)
    const failingWrite: DepsFs = {
      ...base,
      writeFile: async () => {
        throw new Error('EACCES 只读')
      }
    }
    const warnings: string[] = []
    const r = await checkDependencies(ROOT, { install, fs: failingWrite, warn: (m) => warnings.push(m) })
    expect(r).toMatchObject({ ok: true, installed: true })
    expect(calls).toHaveLength(1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(RECORD)
    expect(warnings[0]).toContain('EACCES 只读')
    expect(warnings[0].split('\n')).toHaveLength(1)
  })

  it('写记录成功：不打印警告', async () => {
    const world = await installedWorld()
    world.files.set(LOCK, 'lock v5\n')
    const { install } = fakeInstall(world)
    const warnings: string[] = []
    await checkDependencies(ROOT, { install, fs: fakeFs(world), warn: (m) => warnings.push(m) })
    expect(warnings).toEqual([])
  })

  it('生产模式下 FLAGSHIP_DEPS_ROOT 不生效：核对的仍是仓库根目录（TK-722）', () => {
    expect(depsRootFor(ROOT, { FLAGSHIP_DEPS_ROOT: '/elsewhere' })).toBe(ROOT)
    expect(depsRootFor(ROOT, { FLAGSHIP_TEST_MODE: '0', FLAGSHIP_DEPS_ROOT: '/elsewhere' })).toBe(ROOT)
    expect(depsRootFor(ROOT, {})).toBe(ROOT)
  })

  it('测试模式下 FLAGSHIP_DEPS_ROOT 才生效（TK-722）', () => {
    expect(depsRootFor(ROOT, { FLAGSHIP_TEST_MODE: '1', FLAGSHIP_DEPS_ROOT: '/tmp/fake' })).toBe('/tmp/fake')
  })

  it('没有 yarn.lock、没有补丁目录也能核对（指纹只用拿到的内容）', async () => {
    const world: World = { files: new Map([[PKG, '{}']]), mtimes: new Map() }
    const fp = await dependencyFingerprint(ROOT, fakeFs(world))
    expect(fp).toMatch(/^[0-9a-f]{64}$/)
    expect(await dependencyFingerprint(ROOT, fakeFs(world))).toBe(fp)
  })
})
