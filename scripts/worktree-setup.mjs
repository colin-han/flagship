// scripts/worktree-setup.sh 的入口（TK-652）：接上真实的进程、时钟与中断信号，逻辑在 worktree-setup-lib.mjs。
/* global AbortController */
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import console from 'node:console'
import process from 'node:process'
import { setTimeout } from 'node:timers'
import { CLONEFILE_PY, setupWorktree } from './worktree-setup-lib.mjs'

const args = process.argv.slice(2)
const unknown = args.filter((a) => a !== '--replace')
if (unknown.length > 0) {
  console.error(`用法：bash scripts/worktree-setup.sh [--replace]（不认识的参数：${unknown.join(' ')}）`)
  process.exit(2)
}

const controller = new AbortController()
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => controller.abort())

const run = (argv, { cwd, capture } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'] })
    const chunks = []
    child.stdout?.on('data', (d) => chunks.push(d))
    const stop = () => child.kill('SIGTERM')
    controller.signal.addEventListener('abort', stop)
    child.once('error', reject)
    child.once('close', (code) => {
      controller.signal.removeEventListener('abort', stop)
      resolve({ code: code ?? 1, stdout: Buffer.concat(chunks).toString('utf8') })
    })
  })

const result = await setupWorktree(
  { cwd: process.cwd(), replace: args.includes('--replace') },
  {
    run,
    clonefile: async (from, to) => {
      const r = await run(['python3', '-I', '-c', CLONEFILE_PY, from, to])
      if (r.code !== 0) throw new Error(`clonefile 失败（退出码 ${r.code}）`)
    },
    isAlive: (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (e) {
        return e.code === 'EPERM'
      }
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (text) => console.log(`[worktree-setup] ${text}`),
    pid: process.pid,
    platform: process.platform,
    env: process.env,
    yarn: (process.env.WORKTREE_SETUP_YARN || 'yarn').split(' ').filter(Boolean),
    signal: controller.signal
  }
)
process.exitCode = result.code
