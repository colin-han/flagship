import { z } from 'zod'
import { MODEL_SLOTS } from '../shared/modelProfiles'

/**
 * IPC `updateSettings` 的补丁入参 schema（TK-207：从 ipc.ts 拆出，便于单测；ipc.ts 依赖 electron）。
 * 渲染进程传来的一切都视为不可信；`.strict()` 拒绝未知字段，所以界面能改的每个 AppSettings 键都必须列在这里。
 */
const opt = <T extends z.ZodType>(s: T): z.ZodOptional<z.ZodNullable<T>> => s.nullable().optional()
// 只做形状校验；取值范围与 profile 规则由 settings.ts 的 parseSettings 整体校验（失败整体拒绝）。
export const settingsPatch = z
  .object({
    claudePath: opt(z.string().max(1000)),
    mcpPort: opt(z.number()),
    selfProject: opt(z.string().max(100)),
    autoUpdate: opt(z.boolean()),
    hotUpdate: opt(z.boolean()),
    signingNoticeDismissed: opt(z.boolean()),
    releaseBranch: opt(z.string().max(200)),
    notifications: opt(z.boolean()),
    autoRestartStaleSessions: opt(z.boolean()),
    backgroundStatusLine: opt(z.boolean()),
    showActivity: opt(z.boolean()),
    coordinator: opt(z.boolean()),
    coordinatorResources: opt(z.boolean()),
    coordinatorSlot: opt(z.enum(MODEL_SLOTS)),
    disabledSessionPlugins: opt(z.array(z.string().min(1).max(200)).max(100)),
    preventIdleSleep: opt(z.boolean()),
    hangGuard: opt(z.boolean()),
    runMode: opt(z.enum(['default', 'poor', 'efficiency'])),
    triageRouter: opt(z.enum(['haiku', 'jev'])),
    jevConfidence: opt(z.number()),
    mainEntryView: opt(z.enum(['timeline', 'grouped'])),
    // 归档压缩包目录（D-69）：绝对路径由 settings.ts 的 parseSettings 校验
    archiveDir: opt(z.string().min(1).max(1000)),
    sleepGuardNotBeforeHours: opt(z.number().min(0).max(24 * 30)),
    longRunExclude: opt(z.array(z.string().min(1).max(200)).max(100)),
    taskReviewIntervalMin: opt(z.number()),
    gitAutoFetchMin: opt(z.number()),
    watchdog: opt(z.record(z.string(), z.union([z.number(), z.boolean()]))),
    defaultModel: opt(z.string().max(100)),
    // TK-217：形状宽松校验；内容（过滤预设 / 非法名、去重、上限）由 settings.ts 的 parseSettings 统一整理
    recentCustomModels: opt(z.array(z.string().min(1).max(100)).max(200)),
    terminal: opt(z.object({ fontSize: z.number().optional(), lineHeight: z.number().optional() }).strict()),
    // 界面（设置页 / 模型 context 上限与价格编辑）会提交；取值范围仍由 settings.ts 的 parseSettings 统一校验（TK-207）
    contextWindow: opt(z.object({ default: z.number().optional(), extended: z.number().optional(), models: z.record(z.string(), z.number()).optional() }).strict()),
    costPrices: opt(
      z.record(
        z.string(),
        z.object({ input: z.number(), output: z.number(), cacheWrite: z.number(), cacheRead: z.number(), currency: z.enum(['USD', 'CNY']).optional() }).strict()
      )
    ),
    modelProviders: opt(
      z.record(z.string(), z.object({ set: z.record(z.string(), z.string()), clear: z.array(z.string()), secretKeys: z.array(z.string()) }).strict())
    ),
    // 模型 Profile（TK-278）：形状宽松校验；6 槽位齐全 / 模型名合法性 / contextLimit 取值由 settings.ts 的 parseSettings 统一校验
    modelProfiles: opt(z.record(z.string(), z.record(z.string(), z.object({ model: z.string(), modelProvider: z.string().min(1), contextLimit: z.number().int().optional() }).strict()))),
    // 默认 Model Provider / 默认 Profile（TK-332）：存在性在保存前由 settingsOps 校验
    defaultModelProvider: opt(z.string().min(1).max(100)),
    defaultModelProfile: opt(z.string().min(1).max(100)),
    // 智能 Profile（TK-333）：形状宽松校验；IP / MAC / 映射目标由 settings.ts 的 parseSettings 统一校验
    smartProfiles: opt(
      z.record(
        z.string(),
        z
          .object({
            kind: z.literal('smart'),
            gateways: z.array(z.object({ ip: z.string().max(64), mac: z.string().max(32).optional(), profile: z.string().max(100) }).strict()).max(200),
            fallback: z.string().max(100).optional()
          })
          .strict()
      )
    )
  })
  .strict()
