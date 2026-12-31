/**
 * 一次性 agent 的统一启动（TK-734）：每种只读 agent 的参数与禁读规则、超时、取消、进程登记、错误分类。
 * 全部用假的 claude（注入 spawn / run），不启动进程。
 */
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { researchArgs } from '../../../src/main/research/prompt'
import { parseDiff } from '../../../src/main/review/mergeReviewDiff'
import { readOnlyArgs, recoverOneShots, requireResult, runClaude, runningOneShots, runOneShot, type ClaudeSpawn } from '../../../src/main/session/oneShotClaude'

// 重启后清理要查 ps、结束进程：换成假的
const ps = vi.hoisted(() => ({ outputs: [] as string[], kills: [] as unknown[] }))
vi.mock('../../../src/main/proc/boundedExec', () => ({ execBounded: async () => ({ stdout: ps.outputs.shift() ?? '', stderr: '' }) }))
vi.mock('../../../src/main/proc/killTree', async (actual) => ({
  ...(await actual<typeof import('../../../src/main/proc/killTree')>()),
  killProcessTree: (target: unknown) => {
    ps.kills.push(target)
    return true
  }
}))

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'one-shot-'))
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

/** 假的 claude 进程：由测试决定何时输出、退出。 */
function fakeClaude(): { spawn: ClaudeSpawn; started: () => Array<{ args: string[]; env: Record<string, string> }>; exit: (stdout: string, code?: number) => void; killed: () => boolean } {
  const calls: Array<{ args: string[]; env: Record<string, string> }> = []
  let child: EventEmitter & { stdout: PassThrough }
  let killed = false
  const spawn: ClaudeSpawn = (_bin, args, o) => {
    calls.push({ args, env: o.env })
    const stdin = new PassThrough()
    stdin.resume()
    const c = Object.assign(new EventEmitter(), {
      // 不存在的进程号：按进程组结束会失败，落到 kill()
      pid: 999_999_999,
      stdin,
      stdout: new PassThrough(),
      kill: () => {
        killed = true
        queueMicrotask(() => c.emit('close', null))
        return true
      }
    })
    child = c
    return c
  }
  return {
    spawn,
    started: () => calls,
    killed: () => killed,
    exit: (stdout, code = 0) => {
      child.stdout.write(stdout)
      setImmediate(() => child.emit('close', code))
    }
  }
}

const options = (over: Partial<Parameters<typeof runOneShot>[3]> = {}): Parameters<typeof runOneShot>[3] => ({
  source: 'decision-review',
  what: '审查',
  cwd: dir,
  env: {},
  timeoutMs: 60_000,
  signal: new AbortController().signal,
  ...over
})

describe('只读参数：每种只读 agent 都读不到密钥文件', () => {
  const agents: Array<[string, string[]]> = [
    ['合并审查', readOnlyArgs({ model: 'm', system: 's' })],
    ['验证与 memory 改进', readOnlyArgs({ model: 'm', system: 's', addDir: '/tmp/x' })],
    ['调研', researchArgs({ model: 'm', mcpConfig: '/tmp/mcp.json' })]
  ]

  it.each(agents)('%s', (_name, args) => {
    const value = (flag: string): string | undefined => args[args.indexOf(flag) + 1]
    const deny = (JSON.parse(value('--settings') ?? '{}') as { permissions?: { deny?: string[] } }).permissions?.deny ?? []
    for (const name of ['.env*', 'secrets.json', '*.pem', 'id_rsa*', '.git']) expect(deny).toContain(`Read(**/${name})`)
    expect([value('--tools'), value('--permission-mode'), value('--setting-sources')]).toEqual(['Read,Grep,Glob', 'default', ''])
    expect(args).toContain('--strict-mcp-config')
  })

  it('只有调研保留会话记录（要接着问）', () => {
    expect(readOnlyArgs({ model: 'm', system: 's' })).toContain('--no-session-persistence')
    expect(researchArgs({ model: 'm', mcpConfig: 'c' })).not.toContain('--no-session-persistence')
  })
})

describe('运行', () => {
  const run = (claude: ReturnType<typeof fakeClaude>, over: Partial<Parameters<typeof runOneShot>[3]> = {}): ReturnType<typeof runOneShot> =>
    runOneShot('claude', [], 'q', { ...options(over), run: (b, a, i, o) => runClaude(b, a, i, { ...o, spawn: claude.spawn }) })

  it('超时只算电脑醒着的时间', async () => {
    vi.useFakeTimers()
    const claude = fakeClaude()
    const done = run(claude, { timeoutMs: 3000 }).then(() => '成功', (e: Error) => e.message)
    await vi.advanceTimersByTimeAsync(1000)
    vi.setSystemTime(Date.now() + 3_600_000) // 休眠一小时
    await vi.advanceTimersByTimeAsync(1000)
    expect(claude.killed()).toBe(false)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await done).toContain('审查超时')
  })

  it('取消', async () => {
    const claude = fakeClaude()
    const ctl = new AbortController()
    const done = run(claude, { signal: ctl.signal }).then(() => '成功', (e: Error) => e.message)
    ctl.abort()
    expect(await done).toContain('审查已取消')
    expect(claude.killed()).toBe(true)
  })

  it('运行中登记进程和在跑列表，结束后清掉', async () => {
    const claude = fakeClaude()
    const procDir = join(dir, 'procs')
    const done = runOneShot('claude', [], 'q', { ...options({ procDir }), run: (b, a, i, o) => runClaude(b, a, i, { ...o, spawn: claude.spawn }) })
    const [file] = await readdir(procDir)
    const marker = JSON.parse(await readFile(join(procDir, file), 'utf8')) as { pid: number; cwd: string; token: string }
    expect([marker.pid, marker.cwd]).toEqual([999_999_999, dir])
    expect(claude.started()[0].env['FLAGSHIP_CHECK_TOKEN']).toBe(marker.token)
    expect(runningOneShots()).toMatchObject([{ source: 'decision-review', cwd: dir }])
    claude.exit('{}')
    await done
    expect([existsSync(join(procDir, file)), runningOneShots()]).toEqual([false, []])
  })

  it('app 意外退出后：按登记结束残留进程并清掉登记', async () => {
    const claude = fakeClaude()
    const procDir = join(dir, 'procs')
    const done = runOneShot('claude', [], 'q', { ...options({ procDir }), run: (b, a, i, o) => runClaude(b, a, i, { ...o, spawn: claude.spawn }) })
    const token = claude.started()[0].env['FLAGSHIP_CHECK_TOKEN']
    ps.outputs.push(`999999999 999999999 ${new Date().toString()}\n`) // 之后再查，进程组已经没了
    await recoverOneShots(procDir)
    expect(ps.kills).toEqual([{ pgid: 999_999_999, token }])
    expect(await readdir(procDir)).toEqual([])
    claude.exit('{}')
    await done
  })

  it.each([
    ['额度用完', { is_error: true, result: 'Claude AI usage limit reached' }, true],
    ['网络错误', { is_error: true, result: 'API Error: Connection error' }, true],
    ['鉴权失败', { is_error: true, result: 'API Error: 401 authentication_error' }, false]
  ])('%s：是否值得重试', (_name, out, retryable) => {
    expect(() => requireResult({ stdout: '', code: 1 }, out)).toThrow(expect.objectContaining({ retryable }) as Error)
  })
})

describe('给审查与验证的改动', () => {
  it('密钥文件只列文件名，不带内容', () => {
    const diff = ['diff --git a/app/.env b/app/.env', '--- a/app/.env', '+++ b/app/.env', '@@ -1 +1 @@', '-API_KEY=old', '+API_KEY=fake-value', ''].join('\n')
    const [file] = parseDiff(diff)
    expect([file.path, file.text.includes('fake-value'), file.text.includes('内容不提供')]).toEqual(['app/.env', false, true])
  })
})
