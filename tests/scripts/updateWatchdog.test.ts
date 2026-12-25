import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../helpers/timeouts'
import { waitFor } from '../helpers/waitFor'

/**
 * update-watchdog.sh（TK-30）：超时后先弹系统确认框（假的 osascript），选「继续等待」就再等一段；
 * 回滚 / 无人应答 / 不弹框环境照旧回滚。PATH 前置假命令目录，测试里绝不能调到真的
 * osascript / pkill / pgrep / open / launchctl；时长与每轮实际睡眠经环境变量缩短，不等真实的 90s / 120s / 5min。
 */
const SCRIPT = resolve(__dirname, '../../scripts/update-watchdog.sh')
const COMMIT = 'abcdef1234567890'
const T = REAL_PROCESS_TIMEOUT_MS

let root: string
let dataDir: string
let app: string
let prev: string
let rec: string
let bin: string

const writeExec = (path: string, content: string): void => {
  writeFileSync(path, content)
  chmodSync(path, 0o755)
}

/** 搭假命令目录：所有命令只往 rec/ 里记参数；osascript 按模式返回。 */
const makeBin = (mode: 'answer' | 'hang' | 'fail', answer: string): void => {
  rmSync(bin, { recursive: true, force: true })
  mkdirSync(bin, { recursive: true })
  const osascript =
    mode === 'hang'
      ? `#!/bin/sh
printf '%s\\n' "$*" >> "${rec}/osascript.args"
sleep 30 &
child=$!
# 前台等 sleep 时 sh 要等它结束才处理 TERM，会白等 30 秒
trap 'echo TERM >> "${rec}/osascript.term"; kill "$child"; exit 0' TERM
wait "$child"
`
      : `#!/bin/sh
printf '%s\\n' "$*" >> "${rec}/osascript.args"
${mode === 'fail' ? 'exit 1' : `echo '${answer}'`}
`
  writeExec(join(bin, 'osascript'), osascript)
  writeExec(join(bin, 'pkill'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${rec}/pkill.args"\nexit 0\n`)
  writeExec(join(bin, 'pgrep'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${rec}/pgrep.args"\nexit 1\n`)
  writeExec(join(bin, 'open'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${rec}/open.args"\nexit 0\n`)
  writeExec(join(bin, 'launchctl'), '#!/bin/sh\necho Aqua\n')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fl-watchdog-'))
  dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'logs'), { recursive: true })
  app = join(root, 'Flagship.app')
  prev = join(root, 'Prev.app')
  rec = join(root, 'rec')
  bin = join(root, 'bin')
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
  writeFileSync(join(app, 'Contents/MacOS/Flagship'), 'NEW')
  mkdirSync(join(prev, 'Contents/MacOS'), { recursive: true })
  writeFileSync(join(prev, 'Contents/MacOS/Flagship'), 'PREV')
  mkdirSync(rec, { recursive: true })
  makeBin('answer', '')
  // 启动日志（现场记录用）：最后一条阶段标记会被抄进守护日志与弹框文案
  writeFileSync(join(dataDir, 'logs', 'startup-20261215-200000.log'), '# Flagship 启动耗时\n+941ms (Δ941ms) app: controller\n+1456ms (Δ515ms) flagship: restoring\n')
})

afterEach(() => {
  // 兜底：按 pid 清掉可能残留的假 osascript（hang 模式 sleep 30）——只杀命令行里带本次临时目录的进程
  const leftovers = spawnSync('pgrep', ['-f', root], { encoding: 'utf8' })
  for (const pid of (leftovers.stdout ?? '').split('\n').filter((p) => /^\d+$/.test(p.trim()))) {
    try {
      process.kill(Number(pid), 'SIGKILL')
    } catch {
      /* 已退出 */
    }
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

/**
 * 测试环境：假命令目录 + 缩短的确认框 / 继续等待时长；去掉 FLAGSHIP_E2E。每「秒」实际只睡 0.05 秒（TK-572）。
 * 确认框时限给足 600 轮：假 osascript 在机器忙时启动可能要几秒，不能被当成无人应答。
 */
const testEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  PATH: `${bin}:${process.env.PATH ?? ''}`,
  FLAGSHIP_WATCHDOG_PROMPT_TIMEOUT_SEC: '600',
  FLAGSHIP_WATCHDOG_EXTRA_WAIT_SEC: '4',
  FLAGSHIP_WATCHDOG_POLL_SEC: '1',
  FLAGSHIP_WATCHDOG_NAP_SEC: '0.05',
  ...extra
})

const writeLaunchOk = (): void => writeFileSync(join(dataDir, 'launch-ok'), `${COMMIT}\n`)

const runScript = (timeoutSec: number): ReturnType<typeof spawnSync> =>
  spawnSync('bash', [SCRIPT, dataDir, COMMIT, app, prev, String(timeoutSec)], {
    env: testEnv(),
    encoding: 'utf8',
    timeout: 100_000
  })

const argsOf = (cmd: string): string[] =>
  existsSync(join(rec, `${cmd}.args`)) ? readFileSync(join(rec, `${cmd}.args`), 'utf8').split('\n').filter((l) => l !== '') : []

const failedReason = (): string => {
  try {
    return (JSON.parse(readFileSync(join(dataDir, 'update-failed.json'), 'utf8')) as { reason: string }).reason
  } catch {
    return ''
  }
}

describe('update-watchdog.sh（TK-30：超时先确认，再决定回滚或继续等待）', () => {
  it('超时前写出 launch-ok：退出码 0，没调 osascript、没回滚', () => {
    writeLaunchOk()
    const r = runScript(4)
    expect(r.status).toBe(0)
    expect(argsOf('osascript')).toEqual([])
    expect(existsSync(join(dataDir, 'update-failed.json'))).toBe(false)
    expect(readFileSync(join(app, 'Contents/MacOS/Flagship'), 'utf8')).toBe('NEW')
  }, T)

  it('超时、确认框选「继续等待」：不回滚；随后 launch-ok 出现 → 退出码 0，备份原样保留', async () => {
    makeBin('answer', 'button returned:继续等待')
    const p = spawn('bash', [SCRIPT, dataDir, COMMIT, app, prev, '4'], { env: testEnv({ FLAGSHIP_WATCHDOG_EXTRA_WAIT_SEC: '600' }) })
    const code = new Promise<number | null>((resolve) => p.on('exit', (c) => resolve(c)))
    // 等脚本处理完「继续等待」进入加时窗口后，再写出 launch-ok
    const watchdogLog = join(dataDir, 'logs', 'update-watchdog.log')
    await waitFor(() => expect(readFileSync(watchdogLog, 'utf8')).toContain('用户选择继续等待'))
    writeLaunchOk()
    const c = await code
    expect(c).toBe(0)
    expect(existsSync(join(dataDir, 'update-failed.json'))).toBe(false)
    expect(existsSync(prev)).toBe(true) // 备份没被动
    expect(readFileSync(join(app, 'Contents/MacOS/Flagship'), 'utf8')).toBe('NEW')
    expect(readFileSync(join(dataDir, 'logs', 'update-watchdog.log'), 'utf8')).toContain('继续等待后启动成功')
  }, T)

  it('超时、确认框选「回滚到上一版」：恢复备份、update-failed.json 写明用户选择，且抄了启动日志现场', () => {
    makeBin('answer', 'button returned:回滚到上一版')
    const r = runScript(4)
    expect(r.status).toBe(0)
    expect(readFileSync(join(app, 'Contents/MacOS/Flagship'), 'utf8')).toBe('PREV')
    expect(existsSync(prev)).toBe(false)
    expect(failedReason()).toContain('用户选择回滚')
    // 现场记录：启动日志末尾与最后一条阶段标记进了守护日志；弹框文案带上提交号与阶段
    const log = readFileSync(join(dataDir, 'logs', 'update-watchdog.log'), 'utf8')
    expect(log).toContain('flagship: restoring')
    expect(log).toContain('startup-20261215-200000.log')
    expect(argsOf('osascript').join('\n')).toContain('abcdef1')
    expect(argsOf('pkill').length).toBeGreaterThan(0) // 回滚走的是假 pkill
    expect(argsOf('open').join('\n')).toContain(app)
  }, T)

  it('超时、osascript 非零退出（模拟无人应答 / 弹框失败）：自动回滚，reason 区分路径', () => {
    makeBin('fail', '')
    const r = runScript(4)
    expect(r.status).toBe(0)
    expect(readFileSync(join(app, 'Contents/MacOS/Flagship'), 'utf8')).toBe('PREV')
    expect(failedReason()).toContain('确认框无人应答')
  }, T)

  it('FLAGSHIP_E2E=1：不弹框直接回滚', () => {
    const env = testEnv()
    env['FLAGSHIP_E2E'] = '1'
    const r = spawnSync('bash', [SCRIPT, dataDir, COMMIT, app, prev, '4'], { env, encoding: 'utf8', timeout: 100_000 })
    expect(r.status).toBe(0)
    expect(argsOf('osascript')).toEqual([])
    expect(readFileSync(join(app, 'Contents/MacOS/Flagship'), 'utf8')).toBe('PREV')
    expect(failedReason()).toContain('不弹确认框的环境')
  }, T)

  it('弹框期间写出 launch-ok：假 osascript 被按 pid 结束，按启动成功收尾，不回滚', async () => {
    makeBin('hang', '')
    const p = spawn('bash', [SCRIPT, dataDir, COMMIT, app, prev, '4'], { env: testEnv() })
    const code = new Promise<number | null>((resolve) => p.on('exit', (c) => resolve(c)))
    await waitFor(async () => expect(argsOf('osascript').length).toBeGreaterThan(0))
    writeLaunchOk()
    const c = await code
    expect(c).toBe(0)
    expect(existsSync(join(dataDir, 'update-failed.json'))).toBe(false)
    expect(readFileSync(join(app, 'Contents/MacOS/Flagship'), 'utf8')).toBe('NEW')
    // 弹框进程被结束（假 osascript 收到 TERM，证明走的是记下的 pid，不是 pkill 按名字）
    expect(readFileSync(join(rec, 'osascript.term'), 'utf8')).toContain('TERM')
  }, T)

  it('连续 3 次继续等待仍未启动：第 3 次到期后自动回滚', () => {
    makeBin('answer', 'button returned:继续等待')
    const r = runScript(4)
    expect(r.status).toBe(0)
    expect(argsOf('osascript')).toHaveLength(3)
    expect(readFileSync(join(app, 'Contents/MacOS/Flagship'), 'utf8')).toBe('PREV')
    expect(failedReason()).toContain('继续等待 3 次后仍未启动')
  }, T)
})
