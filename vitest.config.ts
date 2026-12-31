import { resolve } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'
import timingsReporter from './scripts/test-timings-vitest.mjs'
import { testGitEnv } from './tests/helpers/gitEnv'
import { REAL_PROCESS_TIMEOUT_MS, REAL_PROCESS_WAIT_MS } from './tests/helpers/timeouts'

/**
 * 真实进程用例（git worktree / bash / claude CLI 探测）：机器繁忙时进程创建延迟会膨胀数百倍，
 * 与其他用例争抢 CPU 会互相拖垮（TK-79）。它们单独成组：限制并发为 2、超时放宽，
 * 新增这类用例时把文件加进下面的 REAL_PROCESS_FILES，并使用 tests/helpers/timeouts.ts 里的统一常量。
 *
 * 合并检查（`yarn check:merge`）只跑这一组里与改动有关的文件（TK-572）：按导入关系判断；
 * 用例执行的脚本等没有导入关系的，写进 scripts/check-merge-lib.mjs 的对应表。
 */
const REAL_PROCESS_FILES = [
  'tests/main/verify/testSelector.test.ts',
  // worktree 依赖脚本：真实 git 与 clonefile(2)（TK-652）
  'tests/scripts/worktreeSetupScript.test.ts',
  'tests/main/git/fakeGit.test.ts',
  'tests/main/git/*.real.test.ts',
  'tests/main/proc/boundedExec.test.ts',
  // 检查命令的进程清理：真实进程树（本机看板 TK-575）
  'tests/main/proc/checkTree.test.ts',
  'tests/scripts/hangGuard.test.ts',
  'tests/main/resources/mutexCheck.test.ts',
  'tests/main/session/claudeCli.test.ts',
  'tests/main/session/loginEnv.test.ts',
  // node-pty 补丁与 e2e 收尾检查：真实终端进程（TK-663）
  'tests/main/session/spawnHelperOrphan.test.ts',
  'tests/main/update/releaseScript.test.ts',
  'tests/main/update/installScripts.test.ts',
  'tests/scripts/signMac.test.ts',
  // 每日同步远端脚本（D-3 / TK-15）
  'tests/scripts/syncRemote.test.ts',
  // 敏感信息扫描命令行（公开仓库防护）
  'tests/scripts/sensitiveScanCli.test.ts',
  'tests/scripts/resourceCheckCli.test.ts',
  // 更新守护脚本：超时确认框（TK-30，真实 bash + 假 osascript / pkill）
  'tests/scripts/updateWatchdog.test.ts',
  // `flagship` 命令行：真实子进程 + 真实本地接口（D-117）
  'tests/main/external/cli.test.ts',
  // 条件资源的检查脚本：真实 bash（D-136）
  'tests/main/resources/conditionCheck.test.ts',
  // `flagship events`：真实磁盘上只读打开数据库
  'tests/main/external/events.test.ts',
  // 一次性审查：真实 git + 假 claude 进程（TK-556）
  'tests/main/review/decisionReview.test.ts',
  // 调研助手的脚本沙箱与 git 只读查询：真实 sandbox-exec、真实 git
  'tests/main/research/sandbox.test.ts',
  // 建项目助手的受限 git 查询读不出已提交的密钥文件：真实 git（TK-740）
  'tests/main/project/setupGitTools.test.ts',
  // 合并检查：真实 git 取改动列表、真实 vitest 判断相关测试（TK-572）
  'tests/scripts/checkMerge.test.ts',
  // Monitor 的 watch 脚本：真实 bash 与进程组（TK-120）
  'tests/main/monitor/scriptProc.test.ts',
  // 文件名转义交给真实 bash 解释（TK-576 从 quickChange.test.ts 拆出）
  'tests/shared/quickChangeShell.test.ts',
  // 依赖真实磁盘：原子替换、文件锁、数据库落盘与崩溃恢复（TK-576）
  'tests/main/store/atomicFile.test.ts',
  'tests/main/store/atomicFile.lock.test.ts',
  'tests/main/store/timeline/timelineDisk.test.ts'
]

/**
 * 两组都跑的文件（TK-576）：大多数用例只在普通测试里用假 git 跑；标了 `both` / `realOnly` 的关键用例
 * 在耗时测试里用真 git、真磁盘跑（tests/helpers/realGit.ts）。
 */
const BOTH_GROUPS_FILES = [
  'tests/main/fullTest/blame.test.ts',
  'tests/main/fullTest/fullTestDir.test.ts',
  'tests/main/verify/verifier.test.ts',
  'tests/main/git/appMerger.test.ts',
  'tests/main/git/appMergerSubRepos.test.ts',
  'tests/main/git/branchPush.test.ts',
  'tests/main/git/nestedRisk.test.ts',
  'tests/main/git/subRepoMerge.test.ts',
  'tests/main/git/subRepoMounts.test.ts',
  'tests/main/git/subRepoSessions.test.ts',
  'tests/main/git/subRepoClone.test.ts',
  'tests/main/git/repoBranch.test.ts',
  'tests/main/git/mainTasks.test.ts',
  'tests/main/git/quickChange.test.ts',
  'tests/main/git/repoDocService.test.ts',
  'tests/main/git/integrationFiles.test.ts',
  'tests/main/git/integrationDir.test.ts',
  'tests/main/git/reviewLanding.test.ts',
  'tests/main/git/reviewService.test.ts',
  'tests/main/git/artifactGit.test.ts',
  'tests/main/git/gitService.test.ts',
  'tests/main/git/projectCleanup.test.ts',
  'tests/main/git/archivePlan.test.ts',
  'tests/main/git/gitStatus.test.ts',
  'tests/main/git/fileTreeFs.test.ts',
  'tests/main/git/projectArchive.test.ts',
  'tests/main/project/createProject.test.ts',
  'tests/main/project/preflight.test.ts',
  'tests/main/project/settingsFile.test.ts'
]

const env = testGitEnv()
const alias = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  resolve: { alias },
  test: {
    // 默认的控制台输出照旧，另外给成套运行写用时记录（本机看板 TK-631）
    reporters: [...configDefaults.reporters, timingsReporter()],
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          environment: 'node',
          env,
          include: ['tests/**/*.test.ts', 'packages/*/tests/**/*.test.ts'],
          exclude: REAL_PROCESS_FILES,
          // 临时目录与数据库放进内存、git 用假实现；启动进程或写真实磁盘的用例会失败（TK-576）
          setupFiles: ['tests/helpers/memory/setup.ts'],
          // 每个文件一个线程而不是一个进程：同样互相隔离，少启动几百个进程（TK-576）
          pool: 'threads',
          // 限制并发 worker：多个会话同时跑测试时，默认的"每核一个 worker"会让机器严重超载（TK-15）。
          maxWorkers: 4,
          testTimeout: 30_000,
          hookTimeout: 30_000,
          sequence: { groupOrder: 1 }
        }
      },
      {
        resolve: { alias },
        test: {
          name: 'real-process',
          environment: 'node',
          env: { ...env, FLAGSHIP_TEST_REAL: '1', FLAGSHIP_TEST_WAIT_MS: String(REAL_PROCESS_WAIT_MS) },
          include: [...REAL_PROCESS_FILES, ...BOTH_GROUPS_FILES],
          setupFiles: ['tests/helpers/processLimit.ts'],
          maxWorkers: 2,
          testTimeout: REAL_PROCESS_TIMEOUT_MS,
          hookTimeout: REAL_PROCESS_TIMEOUT_MS,
          // 在 unit 组全部跑完之后再执行：真实进程用例不与其余测试争抢 CPU。
          sequence: { groupOrder: 2 }
        }
      }
    ]
  }
})
