import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // 限制并发 worker：多个会话同时跑测试时，默认的"每核一个 worker"会让机器严重超载，
    // 使真实子进程用例的启动延迟膨胀到数秒（TK-15）。
    maxWorkers: 4,
    // git/createProject 用例跑真实 git（worktree add 等），整套并行或机器繁忙时 5s 默认超时会偶发不够。
    testTimeout: 30_000
  }
})
