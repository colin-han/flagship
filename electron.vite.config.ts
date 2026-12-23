import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

const alias = { '@shared': resolve(__dirname, 'src/shared') }

/** 构建时的提交（用于对比主工作分支是否有新提交）；取不到时为 unknown。 */
function buildCommit(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}
/** package.json 的版本号（发布时由 scripts/release.sh 更新）。 */
function appVersion(): string {
  const v: unknown = (JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as { version?: unknown }).version
  return typeof v === 'string' ? v : 'unknown'
}
const define = { __BUILD_COMMIT__: JSON.stringify(buildCommit()), __APP_VERSION__: JSON.stringify(appVersion()) }

export default defineConfig({
  // externalizeDeps：dependencies（含原生模块 node-pty）不打进 main 包，运行时从 node_modules 加载。
  // cli：`flagship` 命令行（D-117），由 resources/bin/flagship 用 app 自带的运行时执行，不依赖 electron API。
  main: { resolve: { alias }, define, build: { externalizeDeps: true, rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts'), cli: resolve(__dirname, 'src/main/cli.ts') } } } },
  preload: { resolve: { alias }, define },
  renderer: { resolve: { alias }, define, plugins: [react()] }
})
