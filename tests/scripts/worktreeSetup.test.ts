import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LOCK_NAME, acquireLock, findCheckout, setupWorktree, type SetupDeps } from '../../scripts/worktree-setup-lib.mjs'

/** worktree 依赖准备（TK-652）：git、yarn、lsof、ps、clonefile 全部是假的，不启动进程。 */
let root: string
let integration: string
let worktree: string
let common: string
beforeEach(async () => {
  await mkdir(join(tmpdir(), 'wts'), { recursive: true })
  root = await realpath(await mkdtemp(join(tmpdir(), 'wts/case-')))
  integration = join(root, 'integration')
  worktree = join(root, 'worker')
  common = join(root, 'common')
  for (const d of [integration, worktree, common]) await mkdir(d, { recursive: true })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

interface Options {
  env?: Record<string, string>
  platform?: string
  /** yarn 调用返回非 0：按「目录名:子命令」匹配，可给剩余次数 */
  failYarn?: Record<string, number>
  cloneError?: string
  lsof?: string
  ps?: string
  statusAfterInstall?: string
  onYarn?: (dir: string, command: string) => void
}

async function rig(o: Options = {}) {
  const yarnCalls: string[] = []
  const logs: string[] = []
  const controller = new AbortController()
  let clock = 0
  let installed = false
  const fail = { ...o.failYarn }
  const name = (dir: string): string => dir.slice(root.length + 1)
  const deps: SetupDeps = {
    run: async (argv, opts) => {
      const [cmd, ...args] = argv
      const ok = (stdout = '') => ({ code: 0, stdout })
      if (cmd === 'lsof') return ok(o.lsof ?? 'p1\nn/somewhere\n')
      if (cmd === 'ps') return ok(o.ps ?? '1 launchd\n')
      if (cmd === 'git') {
        if (args[0] === 'status') return ok(installed ? (o.statusAfterInstall ?? '') : '')
        if (args[1] === '--show-toplevel') return ok(`${opts?.cwd ?? ''}\n`)
        if (args[0] === 'rev-parse') return ok(`${common}\n`)
        return ok(`worktree ${root}/repo\nbranch refs/heads/main\n\nworktree ${integration}\nHEAD abc\nbranch refs/heads/develop\n\nworktree ${worktree}\nbranch refs/heads/task/x\n`)
      }
      const dir = opts?.cwd ?? ''
      const command = args.join(' ')
      yarnCalls.push(`${name(dir)}: ${command}`)
      o.onYarn?.(dir, command)
      const key = `${name(dir)}:${args[0]}`
      if ((fail[key] ?? 0) > 0) {
        fail[key]--
        return { code: 1, stdout: '' }
      }
      if (command === 'install --immutable') {
        installed = true
        await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true })
        if (dir === integration) {
          await writeFile(join(dir, 'node_modules', 'pkg', 'from'), 'integration')
          await mkdir(join(dir, 'node_modules', '.vite'), { recursive: true })
        }
      }
      return ok()
    },
    clonefile: async (from, to) => {
      await mkdir(join(to, 'pkg'), { recursive: true })
      if (o.cloneError) throw new Error(o.cloneError)
      await writeFile(join(to, 'pkg', 'from'), await readFile(join(from, 'pkg', 'from'), 'utf8'))
      for (const n of await readdir(from)) await mkdir(join(to, n), { recursive: true })
    },
    isAlive: (pid) => pid === 999,
    now: () => (clock += 100),
    sleep: async (ms) => void (clock += ms),
    log: (text) => void logs.push(text),
    pid: 500,
    platform: o.platform ?? 'darwin',
    env: { FLAGSHIP_MAIN_BRANCH: 'develop', ...o.env },
    yarn: ['yarn'],
    signal: controller.signal
  }
  return { deps, yarnCalls, logs, controller }
}

const origin = (): Promise<string> => readFile(join(worktree, 'node_modules', 'pkg', 'from'), 'utf8')
const seedOld = async (): Promise<void> => {
  await mkdir(join(worktree, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(worktree, 'node_modules', 'pkg', 'from'), 'old')
}
/** worktree 外没有留下移走的旧目录，锁已释放 */
const clean = async (): Promise<void> => {
  expect((await readdir(root)).sort()).toEqual(['common', 'integration', 'worker'])
  expect(await readdir(common)).toEqual([])
}

describe('findCheckout', () => {
  it('按分支找检出目录：不是仓库目录；跳过 prunable 的', () => {
    const list = 'worktree /r\nbranch refs/heads/main\n\nworktree /gone\nbranch refs/heads/develop\nprunable x\n\nworktree /i\nbranch refs/heads/develop\n'
    expect(findCheckout(list, 'develop')).toBe('/i')
    expect(findCheckout(list, 'nope')).toBeUndefined()
  })
})

describe('新 worktree', () => {
  it('先更新主工作目录的依赖，再克隆，删掉缓存，然后在 worktree 里安装', async () => {
    const r = await rig()
    expect(await setupWorktree({ cwd: worktree }, r.deps)).toEqual({ code: 0, cloned: true })
    expect(r.yarnCalls).toEqual(['integration: install --immutable', 'worker: install --immutable'])
    expect(await origin()).toBe('integration')
    expect(await readdir(join(worktree, 'node_modules'))).toEqual(['pkg'])
    expect(r.logs.join('\n')).toMatch(/克隆 node_modules（用时 [\d.]+ 秒）/)
    await clean()
  })

  it.each<[string, Options, string]>([
    ['不是 macOS', { platform: 'linux' }, '不是 macOS'],
    ['没有检出主工作分支的目录', { env: { FLAGSHIP_MAIN_BRANCH: 'other' } }, '没有找到检出 other 的目录'],
    ['主工作目录安装失败', { failYarn: { 'integration:install': 1 } }, 'yarn install --immutable 失败'],
    ['主工作目录安装后工作区变了', { statusAfterInstall: ' M yarn.lock' }, 'git status 有变化'],
    ['克隆失败（半截目录删掉）', { cloneError: 'not supported' }, 'not supported']
  ])('%s：照常安装', async (_name, options, reason) => {
    const r = await rig(options)
    const result = await setupWorktree({ cwd: worktree }, r.deps)
    expect(result).toMatchObject({ code: 0, cloned: false })
    expect(result.reason).toContain(reason)
    expect(r.yarnCalls.at(-1)).toBe('worker: install --immutable')
    expect(await readdir(join(worktree, 'node_modules'))).toEqual(['pkg'])
  })

  it('克隆后安装失败：删掉克隆的，照常装一次；再失败以非 0 结束', async () => {
    const once = await rig({ failYarn: { 'worker:install': 1 } })
    expect(await setupWorktree({ cwd: worktree }, once.deps)).toMatchObject({ code: 0, cloned: false })
    await expect(origin()).rejects.toThrow()
    await rm(join(worktree, 'node_modules'), { recursive: true })
    const twice = await rig({ failYarn: { 'worker:install': 2 } })
    expect((await setupWorktree({ cwd: worktree }, twice.deps)).code).toBe(1)
    await clean().catch(async () => expect(await readdir(common)).toEqual([]))
  })
})

describe('已有 node_modules', () => {
  it('默认不替换，只安装', async () => {
    await seedOld()
    const r = await rig()
    expect(await setupWorktree({ cwd: worktree }, r.deps)).toMatchObject({ code: 0, cloned: false })
    expect(r.yarnCalls).toEqual(['worker: install --immutable'])
    expect(await origin()).toBe('old')
  })

  it('是符号链接：拒绝', async () => {
    await mkdir(join(root, 'integration', 'node_modules'), { recursive: true })
    await symlink(join(integration, 'node_modules'), join(worktree, 'node_modules'))
    const r = await rig()
    const result = await setupWorktree({ cwd: worktree, replace: true }, r.deps)
    expect(result.code).toBe(1)
    expect(result.reason).toContain('符号链接')
    expect(r.yarnCalls).toEqual([])
  })

  it('--replace 成功：安装和类型检查通过后删掉旧的', async () => {
    await seedOld()
    const r = await rig()
    expect(await setupWorktree({ cwd: worktree, replace: true }, r.deps)).toEqual({ code: 0, cloned: true })
    expect(r.yarnCalls).toEqual(['integration: install --immutable', 'worker: install --immutable', 'worker: typecheck'])
    expect(await origin()).toBe('integration')
    await clean()
  })

  it.each<[string, Options]>([
    ['主工作目录安装失败', { failYarn: { 'integration:install': 1 } }],
    ['克隆失败', { cloneError: 'boom' }],
    ['worktree 安装失败', { failYarn: { 'worker:install': 1 } }],
    ['类型检查失败', { failYarn: { 'worker:typecheck': 1 } }]
  ])('--replace 时%s：旧的移回原位', async (_name, options) => {
    await seedOld()
    const r = await rig(options)
    expect((await setupWorktree({ cwd: worktree, replace: true }, r.deps)).code).toBe(1)
    expect(await origin()).toBe('old')
    await clean()
  })

  it('--replace 中途被中断：旧的移回原位', async () => {
    await seedOld()
    const r = await rig({ onYarn: (dir, command) => (command === 'typecheck' ? r.controller.abort() : undefined) })
    const result = await setupWorktree({ cwd: worktree, replace: true }, r.deps)
    expect(result).toMatchObject({ code: 1, reason: '被中断' })
    expect(await origin()).toBe('old')
    await clean()
  })

  it('上次被强行结束、原位空着：下次运行先把旧的移回来', async () => {
    const left = join(root, '.flagship-old-node_modules-worker-1-2')
    await mkdir(join(left, 'pkg'), { recursive: true })
    await writeFile(join(left, 'pkg', 'from'), 'old')
    const r = await rig()
    expect((await setupWorktree({ cwd: worktree }, r.deps)).code).toBe(0)
    expect(await origin()).toBe('old')
    await clean()
  })

  it('名字互为前缀的别的 worktree 的备份不认：worker 不会认领到 worker-glm 的备份（TK-656）', async () => {
    const left = join(root, '.flagship-old-node_modules-worker-glm-1-2')
    await mkdir(join(left, 'pkg'), { recursive: true })
    await writeFile(join(left, 'pkg', 'from'), 'old')
    const r = await rig()
    expect(await setupWorktree({ cwd: worktree }, r.deps)).toMatchObject({ code: 0, cloned: true })
    expect(await origin()).toBe('integration')
    expect(await readFile(join(left, 'pkg', 'from'), 'utf8')).toBe('old')
  })

  it('备份的进程还在运行：不移回、不动它，提示路径（TK-656）', async () => {
    const left = join(root, '.flagship-old-node_modules-worker-999-1200')
    await mkdir(join(left, 'pkg'), { recursive: true })
    await writeFile(join(left, 'pkg', 'from'), 'old')
    const r = await rig()
    expect(await setupWorktree({ cwd: worktree }, r.deps)).toMatchObject({ code: 0, cloned: true })
    expect(await origin()).toBe('integration')
    expect(await readFile(join(left, 'pkg', 'from'), 'utf8')).toBe('old')
    expect(r.logs.join('\n')).toContain(left)
  })

  it.each<[string, Options]>([
    ['打开着里面的文件', { lsof: 'p42\nn{modules}/pkg/x.node\n' }],
    ['命令行里带着它', { ps: ' 42 node {modules}/.bin/vite\n' }]
  ])('有进程%s：拒绝替换并列出 pid', async (_name, options) => {
    await seedOld()
    const fill = (s: string | undefined): string | undefined => s?.replace('{modules}', join(worktree, 'node_modules'))
    const r = await rig({ lsof: fill(options.lsof), ps: fill(options.ps) })
    const result = await setupWorktree({ cwd: worktree, replace: true }, r.deps)
    expect(result.code).toBe(1)
    expect(result.reason).toContain('pid：42')
    expect(r.yarnCalls).toEqual([])
    expect(await origin()).toBe('old')
  })

  it.each<[string, () => string, Record<string, string>]>([
    ['当前目录就是主工作目录', () => integration, {}],
    ['FLAGSHIP_INTEGRATION=1', () => worktree, { FLAGSHIP_INTEGRATION: '1' }]
  ])('%s：--replace 也只安装', async (_name, dir, env) => {
    const r = await rig({ env })
    expect(await setupWorktree({ cwd: dir(), replace: true }, r.deps)).toMatchObject({ code: 0, cloned: false, reason: '当前目录是主工作目录' })
    expect(r.yarnCalls).toHaveLength(1)
  })
})

describe('锁', () => {
  const lock = (): string => join(common, LOCK_NAME)

  it('有人持有时排队，释放后拿到', async () => {
    const r = await rig()
    await writeFile(lock(), JSON.stringify({ pid: 999, token: 'other' }))
    let slept = 0
    r.deps.sleep = async () => {
      if (++slept === 3) await rm(lock())
    }
    const release = await acquireLock(lock(), r.deps, { waitMs: 60_000, pollMs: 1000 })
    expect(slept).toBe(3)
    expect(r.logs.join('\n')).toContain('排队等待')
    await release?.()
    expect(await readdir(common)).toEqual([])
  })

  it('持有者已退出：接管', async () => {
    const r = await rig()
    await writeFile(lock(), JSON.stringify({ pid: 123, token: 'dead' }))
    const release = await acquireLock(lock(), r.deps, { waitMs: 0, pollMs: 1 })
    expect(JSON.parse(await readFile(lock(), 'utf8'))).toMatchObject({ pid: 500 })
    await release?.()
    expect(await readdir(common)).toEqual([])
  })

  it('排队时收到中断：立即退出，别人的锁不动，不留临时文件（TK-656）', async () => {
    const held = JSON.stringify({ pid: 999, token: 'other' })
    await writeFile(lock(), held)
    const r = await rig()
    // sleep 永远不返回：只有中断能让它结束
    r.deps.sleep = () => {
      r.controller.abort()
      return new Promise<void>(() => undefined)
    }
    expect(await setupWorktree({ cwd: worktree }, r.deps)).toMatchObject({ code: 1, reason: '被中断' })
    expect(r.yarnCalls).toEqual([])
    expect(await readFile(lock(), 'utf8')).toBe(held)
    expect(await readdir(common)).toEqual([LOCK_NAME])
  })

  it('等待超时：不克隆，照常安装，别人的锁不动', async () => {
    const held = JSON.stringify({ pid: 999, token: 'other' })
    await writeFile(lock(), held)
    const r = await rig({ env: { FLAGSHIP_SETUP_LOCK_WAIT: '2', FLAGSHIP_SETUP_LOCK_POLL: '1' } })
    expect(await setupWorktree({ cwd: worktree }, r.deps)).toMatchObject({ code: 0, cloned: false, reason: '等锁超时' })
    expect(r.yarnCalls).toEqual(['worker: install --immutable'])
    expect(await readFile(lock(), 'utf8')).toBe(held)
  })
})
