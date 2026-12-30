import { spawn, type ChildProcess } from 'node:child_process'
import type { runSetupCommand } from '../../src/main/git/worktreeSetup'

/** 普通测试里没有真进程：结束命令时直接让假的 bash 停下，也不去查后代进程 */
export const inProcess = (): Partial<Parameters<typeof runSetupCommand>[0]> => {
  let child: ChildProcess | undefined
  return {
    sweep: false,
    onSpawn: undefined,
    spawn: (cmd, args, o) => {
      child = spawn(cmd, args, { cwd: o.cwd, stdio: ['ignore', o.stdout, o.stdout] })
      return Object.assign(child, { pid: 0 })
    },
    kill: () => void child?.kill('SIGKILL')
  }
}
