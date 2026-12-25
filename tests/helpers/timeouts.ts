/**
 * 会启动真实子进程（git / sh）的用例的超时。
 *
 * 这些用例空闲时只需几十毫秒（git worktree 约 0.6s），但机器繁忙时（多个会话同时跑测试、本机 CPU 被占满）
 * 进程创建延迟会膨胀数百倍，超过 vitest 默认的 5 秒而偶发失败（TK-15 复现：4 路并行时 claudeCli 的
 * defaultExec 与 createProject 用例 5s 超时）。它们测的是真实进程的行为，没法换成 fake，
 * 所以单独放宽超时；纯逻辑用例仍使用默认的 5 秒，保持测试能尽早暴露真正的卡死。
 */
export const REAL_PROCESS_TIMEOUT_MS = 120_000

/**
 * 耗时测试组里 waitFor 的上限（vitest.config.ts 经环境变量设给这一组），比用例上限短一点，到点时报出没等到什么。
 *
 * TK-572 实测：这台机器会间歇进入「启动任何进程都要 0.4～1.3 秒」的状态（平时 4 毫秒，CPU 并没有占满），一次持续几分钟。
 * 一次真实合并要启动约 40 个进程，原来的 20 秒必然不够；先减少了启动次数，剩下的只能等。
 */
export const REAL_PROCESS_WAIT_MS = 100_000

/**
 * 一个用例里就要创建多个真实 git worktree 并多次跑 createProject 的重型用例（如 createProject.test.ts）。
 * 本机空闲、负载约 17 时单个用例已需 9~12 秒；全量并行检查时与其他真实进程用例争抢，曾多次超过 30 秒（TK-97）。
 * 结构性的限并发 / 分组由 TK-79 处理，这里先给足上限，避免反复误打回无关任务。
 */
export const HEAVY_GIT_TIMEOUT_MS = 240_000
