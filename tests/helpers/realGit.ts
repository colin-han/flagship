import { it as base } from 'vitest'

/**
 * 同一个测试文件同时属于两组时（vitest.config.ts 的 BOTH_GROUPS_FILES），每条用例在哪一组跑（TK-576）：
 * - `it`：只在普通测试里跑（内存文件 + 假 git），大多数用例用它；
 * - `both`：真假各跑一遍。合并、快进、冲突、清理这类出错会丢代码的行为，每种留一条；同时核对两种实现一致；
 * - `realOnly`：依赖真实进程、钩子等，假实现测不出来的。
 */
export const isRealGroup = process.env.FLAGSHIP_TEST_REAL === '1'
export const it = base.skipIf(isRealGroup)
export const both = base
export const realOnly = base.runIf(isRealGroup)
