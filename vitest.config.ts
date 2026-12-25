import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

/**
 * 真实进程用例（git worktree / bash / claude CLI 探测）：机器繁忙时进程创建延迟会膨胀数百倍，
 * 与其他用例争抢 CPU 会互相拖垮（TK-79）。它们单独成组：限制并发为 2、超时放宽，
 * 新增这类用例时把文件加进下面的 REAL_PROCESS_FILES，并使用 tests/helpers/timeouts.ts 里的统一常量。
 */
const REAL_PROCESS_FILES = [
  'tests/main/git/**/*.test.ts',
  'tests/main/proc/boundedExec.test.ts',
  'tests/scripts/hangGuard.test.ts',
  'tests/main/project/createProject.test.ts',
  'tests/main/resources/mutexCheck.test.ts',
  'tests/main/session/sessionManager.test.ts',
  'tests/main/session/claudeCli.test.ts',
  'tests/main/session/loginEnv.test.ts',
  'tests/main/update/releaseScript.test.ts',
  'tests/main/update/installScripts.test.ts',
  'tests/main/project/preflight.test.ts',
  // 项目设置保存到 git 仓库（D-6 / TK-21）
  'tests/main/project/settingsFile.test.ts',
  'tests/scripts/signMac.test.ts',
  // 每日同步远端脚本（D-3 / TK-15）
  'tests/scripts/syncRemote.test.ts',
  // 敏感信息扫描命令行（公开仓库防护）
  'tests/scripts/sensitiveScanCli.test.ts',
  'tests/scripts/resourceCheckCli.test.ts',
  // 更新守护脚本：超时确认框（TK-30，真实 bash + 假 osascript / pkill）
  'tests/scripts/updateWatchdog.test.ts',
  // 项目集成目录文件树：真实 git ls-files 用例（TK-32）
  'tests/main/files/projectFiles.test.ts',
  // 手机远程端到端：本地假中继（真实 HTTP 往返，TK-267）
  'tests/main/remote/remoteRelay.test.ts',
  // `flagship` 命令行：真实子进程 + 真实本地接口（D-117）
  'tests/main/external/cli.test.ts',
  // 一次性审查：真实 git + 假 claude 进程（TK-556）
  'tests/main/review/decisionReview.test.ts',
  // 中继部署脚本（TK-265）
  'tests/relayScripts.test.ts'
]

const alias = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          environment: 'node',
          include: ['tests/**/*.test.ts', 'packages/*/tests/**/*.test.ts'],
          exclude: REAL_PROCESS_FILES,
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
          include: REAL_PROCESS_FILES,
          maxWorkers: 2,
          testTimeout: 60_000,
          hookTimeout: 60_000,
          // 在 unit 组全部跑完之后再执行：真实进程用例不与其余测试争抢 CPU。
          sequence: { groupOrder: 2 }
        }
      }
    ]
  }
})
