import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
  // git/createProject 用例跑真实 git（worktree add 等），整套并行或机器繁忙时 5s 默认超时会偶发不够。
  test: { environment: 'node', include: ['tests/**/*.test.ts'], testTimeout: 30_000 }
})
