import { defineConfig } from '@playwright/test'

/**
 * 端到端冒烟测试（TK-187）：Playwright 的 Electron 支持（_electron.launch）驱动构建好的 app。
 *
 * - 测试前需要先构建：`volta run yarn build`（`yarn e2e` 脚本已串起来）。
 * - 每个 app 实例使用独立临时数据目录（FLAGSHIP_APP_DATA_DIR）与临时 HOME（stub 掉 claude CLI 与信任配置），
 *   不拉起真实 claude 会话；见 e2e/helpers/env.ts。
 * - app 是单实例、界面状态互相影响：workers 固定 1，串行执行。
 * - 失败产物（截图 / trace）默认落在 test-results/（已加入 .gitignore）。
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [['list'], ['./scripts/test-timings-playwright.mjs']],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  }
})
