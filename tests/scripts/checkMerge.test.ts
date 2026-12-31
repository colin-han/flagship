import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { changedFiles, type Selection } from '../../scripts/check-merge-lib.mjs'
import { readRecords } from '../../scripts/test-timings-lib.mjs'
import { REAL_PROCESS_TIMEOUT_MS as T } from '../helpers/timeouts'

/** 合并检查（TK-572）：真实 git 取改动列表、真实 vitest 依赖图选测试、假 yarn 验证执行顺序与失败时的输出。 */
const ROOT = resolve(__dirname, '../..')
/** 在子进程里运行时去掉外层 vitest 的标记。 */
const cleanEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VITEST')))

let tmp: string
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'fl-check-merge-')))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

describe('改动列表', () => {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' }).trim()
  const put = (f: string, text: string): void => {
    mkdirSync(join(tmp, f, '..'), { recursive: true })
    writeFileSync(join(tmp, f), text)
  }
  const commit = (f: string, text: string): void => {
    put(f, text)
    git('add', f)
    git('commit', '-qm', f)
  }
  /** develop 在分出任务分支之后又前进了一个提交；检出任务分支。 */
  beforeEach(() => {
    git('init', '-q', '-b', 'develop')
    git('config', 'user.email', 't@example.invalid')
    git('config', 'user.name', 't')
    commit('src/a.ts', 'a\n')
    commit('src/中文.ts', 'a\n')
    git('switch', '-qc', 'task/TK-1')
    commit('src/b.ts', 'b\n')
    git('switch', '-q', 'develop')
    commit('src/other.ts', 'o\n')
    git('switch', '-q', 'task/TK-1')
  })

  it('任务分支上：已提交、已暂存、未暂存、未跟踪、删除都算；主工作分支后来的改动不算；子目录里运行也一样', () => {
    put('src/staged.ts', 's\n')
    git('add', 'src/staged.ts')
    put('src/a.ts', 'changed\n')
    put('src/new.ts', 'n\n')
    git('mv', 'src/中文.ts', 'src/改名.ts')
    const files = ['src/a.ts', 'src/b.ts', 'src/new.ts', 'src/staged.ts', 'src/中文.ts', 'src/改名.ts']
    expect(changedFiles(tmp, 'develop')?.files).toEqual(files)
    expect(changedFiles(join(tmp, 'src'), 'develop')?.files).toEqual(files)
  })

  it('试合并但未提交：只有任务带来的改动；提交之后结果相同', () => {
    git('switch', '-qc', 'review/TK-1', 'develop')
    git('merge', '-q', '--no-ff', '--no-commit', 'task/TK-1')
    expect(git('log', '-1', '--format=%s')).toBe('src/other.ts') // 确实还没提交
    expect(changedFiles(tmp, 'develop')?.files).toEqual(['src/b.ts'])
    git('commit', '-qm', 'merge')
    expect(changedFiles(tmp, 'develop')?.files).toEqual(['src/b.ts'])
  })

  it('没有主工作分支、不是 git 仓库：取不到', () => {
    expect(changedFiles(tmp, 'trunk')).toBeUndefined()
    rmSync(join(tmp, '.git'), { recursive: true })
    expect(changedFiles(tmp, 'develop')).toBeUndefined()
  })
})

describe('按导入关系选测试（本仓库的真实依赖图）', () => {
  const CASES: Record<string, string[] | undefined> = {
    界面: ['src/renderer/App.tsx', 'src/renderer/styles.css'],
    git模块: ['src/main/git/reviewLanding.ts'],
    间接引用: ['src/main/proc/boundedExec.ts'],
    提示词: ['resources/prompts/worker.md'],
    脚本: ['scripts/sign-mac.sh'],
    测试本身: ['tests/main/git/archivePlan.test.ts'],
    配置: ['vitest.config.ts'],
    取不到: undefined
  }
  let r: Record<string, Selection>
  beforeAll(() => {
    const code = `import { openSelector } from ${JSON.stringify(join(ROOT, 'scripts/check-merge-lib.mjs'))}
      const s = await openSelector(${JSON.stringify(ROOT)})
      const out = {}
      for (const [k, files] of ${JSON.stringify(Object.entries(CASES))}) out[k] = await s.select(files ?? undefined)
      await s.close()
      process.stdout.write('\\nRESULT' + JSON.stringify(out))`
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'] })
    r = JSON.parse(out.slice(out.indexOf('\nRESULT') + 7)) as Record<string, Selection>
  }, T)

  it('只改界面：不跑耗时测试，全部列为跳过', () => {
    expect(r['界面']?.run).toEqual([])
    expect(r['界面']?.skip).toContain('tests/main/git/appMerger.test.ts')
    expect(r['界面']?.reason).toBeUndefined()
  })

  it('改 git 模块：跑直接用到它的，跳过无关的', () => {
    expect(r['git模块']?.run).toEqual(expect.arrayContaining(['tests/main/git/reviewLanding.test.ts', 'tests/main/git/appMerger.test.ts', 'tests/main/git/quickChange.test.ts']))
    expect(r['git模块']?.skip).toEqual(expect.arrayContaining(['tests/scripts/hangGuard.test.ts', 'tests/main/update/releaseScript.test.ts']))
  })

  it('改被间接引用的文件：测试没有直接 import 它也会跑', () => {
    expect(readFileSync(join(ROOT, 'tests/main/git/appMerger.test.ts'), 'utf8')).not.toContain('boundedExec')
    expect(r['间接引用']?.run).toEqual(expect.arrayContaining(['tests/main/proc/boundedExec.test.ts', 'tests/main/git/appMerger.test.ts']))
    expect(r['间接引用']?.skip).toContain('tests/scripts/signMac.test.ts')
  })

  it('改提示词（?raw 导入）：跑用到提示词的', () => {
    expect(r['提示词']?.run).toContain('tests/main/project/createProject.test.ts')
  })

  it('改脚本、改测试本身：只跑对应的那个', () => {
    expect(r['脚本']?.run).toEqual(['tests/scripts/signMac.test.ts'])
    expect(r['测试本身']?.run).toEqual(['tests/main/git/archivePlan.test.ts'])
  })

  it('改配置、取不到改动列表：全跑并写明原因', () => {
    expect(r['配置']).toMatchObject({ skip: [], reason: '改了 vitest.config.ts' })
    expect(r['取不到']).toMatchObject({ skip: [], reason: '取不到改动列表' })
    expect(r['配置']?.run.length).toBeGreaterThan(30)
  })
})

describe('yarn check:merge', () => {
  /** 假 yarn：记下参数；参数里有 FAIL_ON 就输出一行原因并失败。 */
  const run = (failOn: string, ...args: string[]): { code: number | null; out: string; calls: string[] } => {
    const bin = join(tmp, 'bin')
    const log = join(tmp, 'calls')
    mkdirSync(bin)
    writeFileSync(join(bin, 'yarn'), `#!/bin/sh\necho "$*" >> "${log}"\ncase "$*" in ${failOn}) echo "具体原因：$1"; exit 3;; esac\n`)
    chmodSync(join(bin, 'yarn'), 0o755)
    // 主工作分支指到不存在的名字：取不到改动，耗时测试全跑，结果不随当前分支变化
    const p = spawnSync(process.execPath, [join(ROOT, 'scripts/check-merge.mjs'), ...args], { cwd: tmp, encoding: 'utf8', env: { ...cleanEnv(), PATH: `${bin}:${process.env.PATH}`, FLAGSHIP_CHECK_BASE: 'no-such-branch', FLAGSHIP_TIMINGS_DIR: join(tmp, 'timings'), FLAGSHIP_TEST_MODE: '1', FLAGSHIP_DEPS_ROOT: tmp } })
    return { code: p.status, out: p.stdout, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] }
  }

  it('全部通过：lint、两项类型检查、全部普通测试、耗时测试，退出码 0', () => {
    const r = run('none')
    expect(r.code).toBe(0)
    // 先核对依赖（这里没有安装记录，所以会安装一次），再并行跑 lint 与两项类型检查
    expect(r.calls[0]).toBe('install --immutable')
    expect(r.calls.slice(1, 4).sort()).toEqual(['lint', 'tsc --noEmit -p tsconfig.node.json', 'tsc --noEmit -p tsconfig.web.json'])
    expect(r.calls[4]).toBe('vitest run --project unit')
    expect(r.calls[5]).toMatch(/^vitest run --project real-process tests\/.*tests\/main\/git\/appMerger\.test\.ts/)
    expect(r.calls).toHaveLength(6)
    expect(r.out).toContain('全部运行，因为取不到改动列表')
    expect(r.out).toContain('全部通过')
    const [record] = readRecords(join(tmp, 'timings'))
    expect(record).toMatchObject({ kind: 'check:merge', part: 'total', ok: true, complete: true })
  }, T)

  it('类型检查失败：退出码 1，指出是哪一项并附输出，不再跑测试', () => {
    const r = run('*tsconfig.web.json')
    expect(r.code).toBe(1)
    expect(r.out).toContain('===== 类型检查（界面） =====\n具体原因：tsc')
    expect(r.out.trim().split('\n').at(-1)).toBe('[check:merge] 失败：类型检查（界面）')
    expect(r.calls).toHaveLength(4) // 安装依赖 + lint + 两项类型检查
  }, T)

  it.each([['*unit*', '普通测试', 5], ['*real-process*', '耗时测试', 6]])('测试失败（%s）：退出码 1，指出是「%s」', (on, name, calls) => {
    const r = run(on, ...[])
    expect(r.code).toBe(1)
    expect(r.out).toContain('具体原因：vitest')
    expect(r.out.trim().split('\n').at(-1)).toBe(`[check:merge] 失败：${name}`)
    expect(r.calls).toHaveLength(calls)
  }, T)

  it('参数写错：退出码 2，什么都不跑', () => {
    const r = run('none', '--relatd')
    expect([r.code, r.calls]).toEqual([2, []])
  }, T)

  it.each([['--list'], ['--names']])('%s 只列出，不核对、不安装依赖', (flag) => {
    const r = run('none', flag)
    expect(r.code).toBe(0)
    expect(r.calls.filter((c) => c.startsWith('install'))).toEqual([])
  }, T)

  it('依赖安装失败：退出码 1，指出是「依赖安装」并附输出，不跑检查', () => {
    const r = run('install*')
    expect(r.code).toBe(1)
    expect(r.out).toContain('===== 依赖安装（还没有安装记录）=====\n具体原因：install')
    expect(r.out.trim().split('\n').at(-1)).toBe('[check:merge] 失败：依赖安装')
    expect(r.calls).toEqual(['install --immutable'])
  }, T)
})
