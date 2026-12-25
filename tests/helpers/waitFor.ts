import { vi } from 'vitest'

/**
 * 等待条件成立（TK-79）：vi.waitFor 默认只等 1 秒，机器繁忙时异步链路（文件锁、真实进程、事件推送）
 * 慢几倍就会误报失败。条件一满足就立即返回，所以放宽上限不会拖慢通过的用例；真正卡死才会等满。
 * 耗时测试组（启动真实进程）用更大的上限，见 timeouts.ts 的 REAL_PROCESS_WAIT_MS。
 */
export const WAIT_FOR_TIMEOUT_MS = Number(process.env.FLAGSHIP_TEST_WAIT_MS) || 20_000

export function waitFor<T>(fn: () => T | Promise<T>, opts: { timeout?: number; interval?: number } = {}): Promise<T> {
  return vi.waitFor(fn, { timeout: WAIT_FOR_TIMEOUT_MS, interval: 25, ...opts }) as Promise<T>
}
