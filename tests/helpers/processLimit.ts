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
const LIMITS: Record<string, number> = {
  // 每一步都要真 git 跑一遍，才能与假 git 对照；TK-711 加了远端一组（remote / ls-remote / fetch / submodule），TK-713 加了 rebase 一组，实际约 397 次
  'tests/main/git/fakeGit.test.ts': 420,
  // 合并、超时、崩溃恢复等关键用例：每条是一次完整的真实合并
  'tests/main/git/appMerger.test.ts': 750,
  // 三个仓库一起合入、变基、冲突全部不动、中途退出后恢复：每条都要准备、合并、检查三个仓库，实际约 905 次
  'tests/main/git/appMergerSubRepos.test.ts': 950,
  // 三个仓库各带一个裸仓库当远端，两条关键用例：新建并补推、一个分叉则都不推；实际约 290 次
  'tests/main/git/branchPush.test.ts': 300,
  // 父任务全程（建分支、两次合入、验收、合回）、冲突解决、合入后重启、父任务目录：每条含多次真实合并，合入后还要建父任务目录
  'tests/main/git/parentTasks.test.ts': 700,
  'tests/main/git/quickChange.test.ts': 350,
  // 发布与同步脚本：每条都要建带远端的真实仓库再执行脚本
  // TK-696 加了 5 条跳过远端 / 补推的用例（实际约 390 次）
  'tests/main/update/releaseScript.test.ts': 420,
  // 归档全流程（真实 git worktree 与 tar）：每条都要建仓库、打包、删除，复查时每次扫描还要对每个 worktree 跑 ls-files 找未跟踪链接（TK-676）；实际约 245 次
  'tests/main/git/projectArchive.test.ts': 260
}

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
