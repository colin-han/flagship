import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, expect } from 'vitest'

/**
 * 耗时测试的进程数上限（TK-576）：每个测试文件直接启动的进程不超过 DEFAULT_LIMIT，防止不知不觉又变多。
 * 超过时先减少：只是用到 git 的用例放进普通测试（那里由假 git 应答），公共的初始化用 repoTemplate 拷贝。
 * 确实需要这么多的，在 LIMITS 里写明；用例减少后把数字调低。脚本里再启动的进程不计。
 */
const DEFAULT_LIMIT = 200
const LIMITS: Record<string, number> = {}

let started = 0
type AnyFn = (this: unknown, ...args: unknown[]) => unknown
const table = childProcess as unknown as Record<string, AnyFn & { [promisify.custom]?: AnyFn }>
for (const name of ['spawn', 'execFile', 'exec', 'fork', 'spawnSync', 'execFileSync', 'execSync']) {
  const original = table[name] as AnyFn & { [promisify.custom]?: AnyFn }
  const counted = (fn: AnyFn): AnyFn =>
    function (this: unknown, ...args) {
      started++
      return fn.apply(this, args)
    }
  const wrapped = counted(original)
  // promisify(execFile) 用的是另一个函数，也要计数
  const custom = original[promisify.custom]
  if (custom) Object.defineProperty(wrapped, promisify.custom, { value: counted(custom) })
  table[name] = wrapped
}
syncBuiltinESMExports()

afterAll(() => {
  const file = relative(resolve(__dirname, '../..'), expect.getState().testPath ?? '')
  const limit = LIMITS[file] ?? DEFAULT_LIMIT
  if (started > limit) throw new Error(`${file} 启动了 ${started} 个进程，上限 ${limit}。请减少，或在 tests/helpers/processLimit.ts 写明原因并调整`)
})
