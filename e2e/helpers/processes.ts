import { execFileSync } from 'node:child_process'

/** 命令行里带 `marker` 的进程。marker 用这次运行独有的临时目录，只会匹配到自己启动的进程。 */
export function processesWith(marker: string): { pid: number; command: string }[] {
  return execFileSync('ps', ['-Axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    .split('\n')
    .flatMap((line) => {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line)
      return m && m[2].includes(marker) && Number(m[1]) !== process.pid ? [{ pid: Number(m[1]), command: m[2] }] : []
    })
}

/**
 * app 退出后的收尾检查（TK-663）：`graceMs` 内仍没退出的进程按 pid 结束，并抛错让用例明确报出来，免得悄悄积累。
 */
export async function reapLeftovers(marker: string, graceMs = 3_000): Promise<void> {
  const deadline = Date.now() + graceMs
  let left = processesWith(marker)
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    left = processesWith(marker)
  }
  if (left.length === 0) return
  for (const p of left) {
    try {
      process.kill(p.pid, 'SIGKILL')
    } catch {
      // 刚好自己退出了
    }
  }
  throw new Error(`app 退出后还有遗留进程（已结束）：\n${left.map((p) => `${p.pid} ${p.command}`).join('\n')}`)
}
