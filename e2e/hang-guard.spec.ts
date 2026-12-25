import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createProjectViaUi, launchApp, NO_WINDOW_RESTORE_ARGS, terminateProcess, type AppInstance } from './helpers/app'
import { disposeE2eEnv } from './helpers/env'
import { readTimeline } from './helpers/timeline'

/**
 * 卡死守护（TK-564）：真实的 app 主进程被卡住 → 守护留证 → 结束并重新打开 → 时间线说明；claude 会话不受影响；正常退出后没有残留。
 * 时长经环境变量缩短；重新打开的实例不归 Playwright 管，用数据目录里的文件与进程列表断言。
 */
const ROOT = resolve(__dirname, '..')
const ELECTRON = join(ROOT, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
const MAIN = join(ROOT, 'out/main/index.js')

const guardEnv = {
  FLAGSHIP_HANG_GUARD: '1',
  FLAGSHIP_HANG_POLL_SEC: '2',
  FLAGSHIP_HANG_STALL_SEC: '14',
  FLAGSHIP_HANG_RELAUNCH: [ELECTRON, MAIN, '--use-mock-keychain', ...NO_WINDOW_RESTORE_ARGS].join('\n')
}
const read = (f: string): string => (existsSync(f) ? readFileSync(f, 'utf8') : '')
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

for (const [name, freeze] of [
  ['被系统暂停', (app: AppInstance) => process.kill(app.electronApp.process().pid as number, 'SIGSTOP')],
  [
    '事件循环被占住',
    (app: AppInstance) =>
      void app.electronApp
        .evaluate(() => {
          for (;;);
        })
        .catch(() => undefined)
  ]
] as const) {
  test(`主进程${name}：留证、自动重启、时间线说明，claude 会话没有中断，退出后无残留`, async () => {
    test.setTimeout(180_000)
    const app = await launchApp({ beforeLaunch: async (env) => void Object.assign(env.launchEnv, guardEnv) })
    const { env } = app
    const proc = app.electronApp.process() // 被结束后 Playwright 不再给出进程对象
    const beat = (): string[] => read(join(env.dataDir, 'hang-guard/heartbeat')).trim().split(' ')
    const ours = (): string[] => execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\n').filter((l) => l.includes('hang-guard.sh') && l.includes(env.dataDir))
    let newPid = 0
    try {
      await createProjectViaUi(app.window, { name: 'Demo', repoPath: env.repoPath })
      const project = join(env.dataDir, 'projects', readdirSync(join(env.dataDir, 'projects'))[0])
      const sessions = (): string => execFileSync(env.claudeStub, ['agents', '--json'], { encoding: 'utf8' })
      await expect.poll(sessions, { timeout: 30_000 }).toContain('task-manager') // 最后一个启动的会话
      await expect.poll(() => read(join(env.dataDir, 'state.json')), { timeout: 10_000 }).toContain('demo')
      const before = sessions()
      expect(ours()).toHaveLength(1)
      const oldPid = Number(beat()[1])

      freeze(app)
      await expect.poll(() => Number(beat()[1]), { timeout: 90_000 }).not.toBe(oldPid)
      newPid = Number(beat()[1])
      expect(alive(oldPid)).toBe(false)

      const dir = readdirSync(join(env.dataDir, 'logs')).find((f) => /^hang-\d/.test(f)) as string
      expect(read(join(env.dataDir, 'logs', dir, 'sample.txt'))).toContain('Call graph')
      await expect.poll(() => readTimeline(project), { timeout: 40_000 }).toContain('没有响应')
      expect(readTimeline(project)).toContain(dir)
      expect(sessions()).toBe(before) // 会话没有被停掉，也没有重新启动

      process.kill(newPid, 'SIGTERM')
      await expect.poll(() => alive(newPid), { timeout: 30_000 }).toBe(false)
      await expect.poll(ours, { timeout: 15_000 }).toEqual([])
    } finally {
      if (newPid && alive(newPid)) process.kill(newPid, 'SIGKILL')
      await terminateProcess(proc, 1_000)
      await disposeE2eEnv(env)
    }
  })
}
