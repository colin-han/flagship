import { execSync } from 'node:child_process'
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
const define = { __BUILD_COMMIT__: JSON.stringify(buildCommit()) }

export default defineConfig({
  // externalizeDeps：dependencies（含原生模块 node-pty）不打进 main 包，运行时从 node_modules 加载。
  main: { resolve: { alias }, define, build: { externalizeDeps: true } },
  preload: { resolve: { alias } },
  renderer: { resolve: { alias }, plugins: [react()] }
})
