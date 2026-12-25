import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS as T } from '../helpers/timeouts'
import { waitFor } from '../helpers/waitFor'

/**
 * 卡死守护脚本（TK-564）：主进程用一个 sleep 进程代替，心跳由用例写；open / sample / osascript 是假的。
 *
 * 除了「卡死」主流程用真实时间，其余用例的时间由测试推进（FLAGSHIP_HANG_CLOCK，TK-572）：
 * 以前都等真实时间，机器忙时一轮检查加留证就可能超过等待上限，偶发失败。
 */
const SCRIPT = resolve(__dirname, '../../resources/bin/hang-guard.sh')
const NEW_PID = 999999

let root: string
let data: string
let rec: string
let main: ChildProcess
let guard: ChildProcess | undefined
let beat = 0
let clock = 0

const exe = (name: string, body: string): void => {
  writeFileSync(join(root, 'bin', name), `#!/bin/bash\n${body}\n`)
  chmodSync(join(root, 'bin', name), 0o755)
}
const heartbeat = (state = 'ok', pid = main.pid): void => writeFileSync(join(data, 'hang-guard', 'heartbeat'), `${++beat} ${pid} ${state}\n`)
const alive = (p: ChildProcess): boolean => p.exitCode === null && p.signalCode === null
const read = (f: string): string => (existsSync(f) ? readFileSync(f, 'utf8') : '')
const log = (): string => read(join(data, 'logs', 'hang-guard.log'))
const evidence = (): string[] => readdirSync(join(data, 'logs')).filter((f) => /^hang-\d/.test(f))
const report = (): { stalledAt: number; detectedAt: number; evidence: string; restarted: boolean } => JSON.parse(readFileSync(join(data, 'hang-guard', 'last-hang.json'), 'utf8'))
const clockFile = (): string => join(rec, 'clock')
const setClock = (t: number): void => {
  clock = t
  writeFileSync(`${clockFile()}.tmp`, `${t}\n`)
  renameSync(`${clockFile()}.tmp`, clockFile())
}
/** 逐秒推进，每一秒都等守护处理完这一轮（或已结束）。 */
const handled = (): Promise<void> => waitFor(() => expect(!alive(guard as ChildProcess) || read(`${clockFile()}.done`).trim() === String(clock)).toBe(true))
const pass = async (seconds: number): Promise<void> => {
  await handled() // 守护已经按当前时间开始等下一轮，才能往前推
  for (let i = 0; i < seconds; i++) {
    setClock(clock + 1)
    await handled()
  }
}

const start = (env: Record<string, string> = {}, o: { realTime?: boolean } = {}): ChildProcess => {
  if (!o.realTime) setClock(0)
  guard = spawn('/bin/bash', [SCRIPT, data, String(main.pid), join(root, 'Demo.app')], {
    detached: true,
    stdio: 'ignore',
    env: {
      PATH: `${join(root, 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: root,
      FAKE_TOKEN: 'secret-value',
      FLAGSHIP_HANG_POLL_SEC: '1',
      FLAGSHIP_HANG_STALL_SEC: '2',
      FLAGSHIP_HANG_GAP_SEC: '30',
      FLAGSHIP_HANG_VERIFY_SEC: '2',
      ...(o.realTime ? {} : { FLAGSHIP_HANG_CLOCK: clockFile() }),
      ...env
    }
  })
  return guard
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fl-hang-'))
  data = join(root, 'data')
  rec = join(root, 'rec')
  for (const d of ['bin', 'rec', 'data/hang-guard', 'data/logs']) mkdirSync(join(root, d), { recursive: true })
  main = spawn('/bin/sleep', ['300'], { stdio: 'ignore' })
  beat = 0
  exe('open', `echo "$*" >> "${rec}/open"; echo "1 ${NEW_PID} ok" > "${data}/hang-guard/heartbeat"`)
  exe('sample', `echo "$*" >> "${rec}/sample"; echo stack > "$4"`)
  exe('osascript', `echo "$*" >> "${rec}/osascript"`)
  heartbeat()
})
afterEach(() => {
  if (guard?.pid !== undefined && alive(guard)) process.kill(-guard.pid, 'SIGKILL')
  guard = undefined
  if (alive(main)) main.kill('SIGKILL')
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('hang-guard.sh', () => {
  it('卡死：留证 → 结束主进程 → 重新打开 → 写报告；证据里没有参数和环境变量；只保留 5 份', async () => {
    for (let i = 1; i <= 6; i++) mkdirSync(join(data, 'logs', `hang-2020010${i}-000000`))
    const g = start({}, { realTime: true })
    await waitFor(() => expect(alive(g)).toBe(false))
    expect(main.signalCode).toBe('SIGKILL')
    expect(read(join(rec, 'open'))).toContain('Demo.app')
    const r = report()
    expect(r.restarted).toBe(true)
    expect(r.detectedAt - r.stalledAt).toBeGreaterThanOrEqual(2)
    const dirs = evidence()
    expect(dirs).toHaveLength(5)
    expect(dirs).toContain(r.evidence)
    const dir = join(data, 'logs', r.evidence)
    expect(readdirSync(dir).sort()).toEqual(['memory.txt', 'process.txt', 'processes.txt', 'sample.txt'])
    const all = readdirSync(dir).map((f) => read(join(dir, f))).join('') + log()
    expect(all).toContain('swapusage')
    expect(all).not.toContain('secret-value')
    expect(all).not.toContain('sleep 300')
    expect(log()).toContain('已重新启动')
    expect(existsSync(join(rec, 'osascript'))).toBe(false)
  }, T)

  it('主进程启动的 Monitor 脚本随之结束；其他子进程（如 claude 会话）不受影响', async () => {
    const pids = join(rec, 'pids')
    writeFileSync(join(data, 'watch.sh'), `echo $$ >> "${pids}"\nwhile :; do /bin/sleep 1; done\n`)
    writeFileSync(join(root, 'other.sh'), `echo $$ >> "${pids}"\nwhile :; do /bin/sleep 1; done\n`)
    main.kill('SIGKILL')
    const js = `const s=require('node:child_process').spawn;for(const f of process.argv.slice(1))s('bash',[f],{detached:true,stdio:'ignore'});setInterval(()=>{},1e6)`
    main = spawn(process.execPath, ['-e', js, join(data, 'watch.sh'), join(root, 'other.sh')], { stdio: 'ignore' })
    await waitFor(() => expect(read(pids).trim().split('\n')).toHaveLength(2))
    const cmd = (pid: string): string => spawnSync('/bin/ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }).stdout
    const all = read(pids).trim().split('\n')
    const watch = all.find((p) => cmd(p).includes('watch.sh')) as string
    const other = all.find((p) => cmd(p).includes('other.sh')) as string
    try {
      heartbeat()
      const g = start()
      await pass(3)
      await waitFor(() => expect(alive(g)).toBe(false))
      await waitFor(() => expect(cmd(watch)).toBe(''))
      expect(cmd(other)).toContain('other.sh')
    } finally {
      for (const p of [watch, other]) if (cmd(p)) process.kill(-Number(p), 'SIGKILL')
    }
  }, T)

  it('一直有响应：不处理；主进程退出后守护自己结束，不重新打开', async () => {
    const g = start()
    for (let i = 0; i < 6; i++) {
      await pass(1)
      heartbeat()
    }
    expect(alive(main) && alive(g)).toBe(true)
    main.kill('SIGKILL')
    await waitFor(() => expect(alive(g)).toBe(false))
    expect(evidence()).toEqual([])
    expect(existsSync(join(rec, 'open'))).toBe(false)
  }, T)

  it('主动退出（quit）：不处理，守护结束', async () => {
    heartbeat('quit')
    const g = start()
    await pass(1)
    await waitFor(() => expect(alive(g)).toBe(false))
    expect(alive(main)).toBe(true)
    expect(evidence()).toEqual([])
  }, T)

  it('正在更新 / 发布（busy）：不处理；超过宽限仍没有响应才处理', async () => {
    heartbeat('busy')
    const g = start({ FLAGSHIP_HANG_BUSY_MAX_SEC: '6' })
    await pass(6) // 第 1 秒读到心跳，到第 6 秒是 5 秒没变
    expect(alive(main)).toBe(true)
    expect(evidence()).toEqual([])
    await pass(1)
    await waitFor(() => expect(alive(g)).toBe(false))
    expect(report().detectedAt - report().stalledAt).toBeGreaterThanOrEqual(6)
  }, T)

  it('系统休眠后唤醒：休眠的时间不算，重新计时', async () => {
    const g = start({ FLAGSHIP_HANG_GAP_SEC: '1', FLAGSHIP_HANG_STALL_SEC: '3' })
    await pass(2)
    process.kill(-(g.pid as number), 'SIGSTOP') // 整个守护停住，等同系统休眠
    setClock(clock + 1000)
    process.kill(-(g.pid as number), 'SIGCONT')
    const woke = clock
    await handled()
    await pass(2) // 醒来后重新计时：不到 3 秒不处理
    expect(alive(main)).toBe(true)
    expect(evidence()).toEqual([])
    await pass(1)
    await waitFor(() => expect(alive(main)).toBe(false))
    expect(clock - woke).toBeGreaterThan(2)
  }, T)

  it('1 小时内已自动重启 2 次：只留证和通知一次，不结束主进程；恢复响应后继续守护', async () => {
    const now = Math.floor(Date.now() / 1000)
    writeFileSync(join(data, 'hang-guard', 'restarts'), `${now - 7200}\n${now - 60}\n${now - 30}\n`)
    const g = start()
    await pass(3)
    await waitFor(() => expect(read(join(rec, 'osascript'))).toContain('不再自动重启'))
    await pass(3)
    expect(alive(main) && alive(g)).toBe(true)
    expect(read(join(rec, 'osascript')).trim().split('\n')).toHaveLength(1)
    expect(report().restarted).toBe(false)
    expect(evidence()).toHaveLength(1)
    heartbeat()
    await pass(1)
    await waitFor(() => expect(log()).toContain('恢复响应'))
  }, T)

  it('留证期间恢复响应：不结束主进程', async () => {
    exe('sample', `echo "2 ${main.pid} ok" > "${data}/hang-guard/heartbeat"; echo stack > "$4"`)
    beat = 100
    const g = start()
    await pass(4)
    await waitFor(() => expect(log()).toContain('恢复响应'))
    expect(alive(main) && alive(g)).toBe(true)
    expect(existsSync(join(data, 'hang-guard', 'restarts'))).toBe(false)
  }, T)

  it('pid 已被别的进程占用（启动时间对不上）：不结束它', async () => {
    exe('ps', `n=$(cat "${rec}/ps" 2>/dev/null || echo 0); case "$*" in *lstart*) n=$((n+1)); echo $n > "${rec}/ps"; echo "start $n";; *) exec /bin/ps "$@";; esac`)
    const g = start()
    await pass(3)
    await waitFor(() => expect(alive(g)).toBe(false))
    expect(alive(main)).toBe(true)
    expect(log()).toContain('不是原来的主进程')
  }, T)

  it('重新打开后没有新实例：再试一次，仍没有就通知用户', async () => {
    exe('open', `echo "$*" >> "${rec}/open"`)
    const g = start()
    await pass(3)
    await waitFor(() => expect(alive(g)).toBe(false))
    expect(read(join(rec, 'open')).trim().split('\n')).toHaveLength(2)
    expect(read(join(rec, 'osascript'))).toContain('请手动打开')
  }, T)
})
