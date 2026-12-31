import { DEFAULT_NIGHTLY_AT } from './fullTest'
import type { MergeChecks, QuickChecks } from './mergeChecks'
import { FLAGSHIP_EVENT } from './messagePrefix'
import { FILES_PLACEHOLDER } from './review/quickChange'
import { DEFAULT_TEST_PATTERNS } from './review/reviewDiff'
import type { SubRepoConfig } from './subRepos'

/**
 * 「合并检查」的开关与配置流程（docs/requirements/merge-checks.md §4）：
 * 用户只管开关，命令由 Architect 填，用户在确认卡上允许后 app 试跑，跑得起来才生效。
 */

export const CHECK_ITEM_IDS = ['merge', 'verify', 'nightly', 'quick'] as const
export type CheckItem = (typeof CHECK_ITEM_IDS)[number]
/** 新建项目默认打开的 */
export const DEFAULT_CHECK_SWITCHES: readonly CheckItem[] = ['merge']
/** 开关之间的依赖：合并前验证要有合并检查 */
export const toggleCheckSwitch = (list: readonly CheckItem[], id: CheckItem, on: boolean): CheckItem[] =>
  CHECK_ITEM_IDS.filter((k) => (k === id ? on : on && id === 'verify' && k === 'merge' ? true : !on && id === 'merge' && k === 'verify' ? false : list.includes(k)))
/** 四项设置之一，或某个子仓库的检查命令 */
export type CheckKey = CheckItem | `sub:${string}`

export const CHECK_ITEMS: ReadonlyArray<{ id: CheckItem; label: string; hint: string }> = [
  { id: 'merge', label: '合并检查', hint: '每次合并前跑的检查' },
  { id: 'verify', label: '合并前验证', hint: 'AI 按改动挑测试，合并前先跑' },
  { id: 'nightly', label: '每晚全量测试', hint: '每晚把全部测试跑一遍' },
  { id: 'quick', label: '小改动直改的检查', hint: 'Architect 直接改小东西时跑的检查' }
]

export const subCheckKey = (path: string): CheckKey => `sub:${path}`
export const subPathOf = (key: CheckKey): string | undefined => (key.startsWith('sub:') ? key.slice(4) : undefined)
export const isCheckKey = (s: string): s is CheckKey => CHECK_ITEMS.some((i) => i.id === s) || /^sub:./.test(s)

export const checkLabel = (key: CheckKey): string => {
  const path = subPathOf(key)
  return path === undefined ? (CHECK_ITEMS.find((i) => i.id === key)?.label ?? key) : `子仓库 ${path} 的检查`
}

export interface CheckConfig {
  mergeChecks?: MergeChecks
  subRepos?: readonly SubRepoConfig[]
}

const hasQuick = (q: QuickChecks | undefined): boolean => (q?.commands?.length ?? 0) > 0 || q?.testCommand !== undefined
const subChecks = (cfg: CheckConfig, path: string): SubRepoConfig['checks'] => cfg.subRepos?.find((r) => r.path === path)?.checks

/** 命令已经填好；开没开另说 */
export function checkConfigured(cfg: CheckConfig, key: CheckKey): boolean {
  const mc = cfg.mergeChecks
  switch (key) {
    case 'merge':
      return (mc?.commands.length ?? 0) > 0
    case 'verify':
      return mc?.verify !== undefined
    case 'nightly':
      return mc?.full !== undefined
    case 'quick':
      return hasQuick(mc?.quick)
    default:
      return Array.isArray(subChecks(cfg, subPathOf(key) ?? ''))
  }
}

export function checkOn(cfg: CheckConfig, key: CheckKey): boolean {
  if (key === 'verify') return cfg.mergeChecks?.verify?.enabled === true
  if (key === 'nightly') return cfg.mergeChecks?.full?.nightly === true
  return checkConfigured(cfg, key)
}

/** 命令大致是做什么的；认不出的原样显示 */
const KINDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(e2e|playwright|cypress|end-to-end)\b/i, '端到端测试'],
  [/type-?check|\btsc\b|\bmypy\b|\bpyright\b/i, '类型检查'],
  [/\b(lint|eslint|oxlint|ruff|flake8|clippy|golangci-lint|vet)\b/i, 'lint'],
  [/\b(format|fmt|prettier)\b/i, '格式检查'],
  [/\b(tests?|vitest|jest|pytest|rspec|ctest)\b/i, '测试'],
  [/\b(build|compile)\b/i, '构建']
]
/** 只是准备环境，不算检查 */
const INSTALL = /\b(install|ci|sync|restore)\b/

/** 一组命令会跑什么，如「lint、类型检查、测试」 */
export function commandsLine(commands: readonly string[]): string {
  const names = commands.map((c) => {
    const bare = c.replace(/\/(?:[^\s"'/]*\/)+/g, '') // 绝对路径的目录名不说明命令做什么
    const kind = KINDS.find(([re]) => re.test(bare))?.[1]
    return kind ?? (INSTALL.test(c) ? undefined : c.length > 40 ? `${c.slice(0, 40)}…` : c)
  })
  const known = [...new Set(names.filter((n) => n !== undefined))]
  return known.length > 0 ? known.join('、') : commands.length > 0 ? '安装依赖' : ''
}

/** 已填好的设置会跑什么，一句话 */
export function checkLine(cfg: CheckConfig, key: CheckKey): string {
  const mc = cfg.mergeChecks
  if (!checkConfigured(cfg, key)) return ''
  switch (key) {
    case 'merge':
      return commandsLine(mc?.commands ?? [])
    case 'verify':
      return `挑着跑 ${(mc?.verify?.groups ?? []).map((g) => g.name).join('、')}；合并时再跑 ${commandsLine(mc?.verify?.required ?? [])}`
    case 'nightly':
      return `${mc?.full?.nightlyAt ?? DEFAULT_NIGHTLY_AT} 跑 ${commandsLine((mc?.full?.commands ?? []).map((c) => c.run))}`
    case 'quick': {
      const line = commandsLine(mc?.quick?.commands ?? [])
      return [line, ...(mc?.quick?.testCommand !== undefined ? ['改动的单元测试'] : [])].filter((x) => x !== '').join('、')
    }
    default: {
      const c = subChecks(cfg, subPathOf(key) ?? '')
      return Array.isArray(c) ? commandsLine(c) : ''
    }
  }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** 改了哪几项 */
export function changedChecks(before: CheckConfig, after: CheckConfig): CheckKey[] {
  const a = before.mergeChecks
  const b = after.mergeChecks
  const out: CheckKey[] = []
  if (!same(a?.commands.length ? a.commands : undefined, b?.commands.length ? b.commands : undefined) || !same(a?.tiers, b?.tiers) || !same(a?.notes, b?.notes)) out.push('merge')
  if (!same(a?.verify, b?.verify)) out.push('verify')
  if (!same(a?.full, b?.full)) out.push('nightly')
  if (!same(a?.quick, b?.quick)) out.push('quick')
  for (const r of after.subRepos ?? []) if (!same(subChecks(before, r.path), r.checks)) out.push(subCheckKey(r.path))
  return out
}

/** 试跑的一条命令 */
export interface TrialStep {
  command: string
  /** 在哪个子仓库里跑；不填 = 主仓库 */
  sub?: string
  /** 命令里的 {files} 换成一个符合这些规则的文件；any = 挑一个常见类型的 */
  pick?: readonly string[] | 'any'
}

/**
 * 用户允许后要试跑哪些命令：合并检查、直改检查把命令完整跑一次；合并前验证跑必跑命令，每组测试挑一个文件；
 * 每晚全量测试不试跑。命令没变的（只改了开关、说明、时间）也不跑。
 */
export function trialSteps(before: CheckConfig, after: CheckConfig): TrialStep[] {
  const a = before.mergeChecks
  const b = after.mergeChecks
  const out: TrialStep[] = []
  const add = (s: TrialStep): void => {
    if (!out.some((x) => x.command === s.command && x.sub === s.sub && same(x.pick, s.pick))) out.push(s)
  }
  const all = (mc: MergeChecks | undefined): string[] => [...(mc?.commands ?? []), ...(mc?.tiers ?? []).flatMap((t) => t.commands)]
  if (!same(all(a), all(b))) for (const command of all(b)) add({ command })
  const v = b?.verify
  if (v && !(same(a?.verify?.required, v.required) && same(a?.verify?.groups, v.groups))) {
    for (const command of v.required) add({ command })
    for (const g of v.groups) add({ command: g.run, pick: g.files })
  }
  const q = b?.quick
  if (q && !same(a?.quick, q)) {
    const fill = (command: string, pick: TrialStep['pick']): TrialStep => (command.includes(FILES_PLACEHOLDER) ? { command, pick } : { command })
    for (const command of q.commands ?? []) add(fill(command, 'any'))
    if (q.testCommand !== undefined) add(fill(q.testCommand, q.testFiles ?? DEFAULT_TEST_PATTERNS))
  }
  for (const r of after.subRepos ?? []) {
    if (Array.isArray(r.checks) && !same(subChecks(before, r.path), r.checks)) for (const command of r.checks) add({ command, sub: r.path })
  }
  return out
}

/** configuring：等 Architect 提交；confirming：确认卡等用户处理；trial：试跑；deciding：能跑但有测试没通过，等用户决定；failed：没成 */
export type CheckStage = 'configuring' | 'confirming' | 'trial' | 'deciding' | 'failed'

/** 正在配置的一项；没有对应记录的，看项目设置本身 */
export interface CheckEntry {
  key: CheckKey
  stage: CheckStage
  /** 进入这一步的时间（ISO） */
  since: string
  /** 用户附的要求 */
  ask?: string
  /** 用户打开了开关：生效时一定打开 */
  open?: true
  /** 本来就配置过，这次是重新配置 */
  again?: true
  /** 生效时一起打开「app 自动合并」 */
  appMerge?: true
  /** 确认卡编号 C-n */
  request?: string
  /** failed：没成的原因 */
  reason?: string
  /** 命令输出的末尾 */
  output?: string
  /** deciding：没通过的测试 */
  tests?: string[]
}

export interface CheckSetupView {
  entries: CheckEntry[]
  /** 正在试跑的命令 */
  current?: { command: string; n: number; total: number; startedAt: number }
  /** 该试跑了但要等 */
  waiting?: string
  /** 新项目的合并检查还没配置好：任务不能合并 */
  gate: boolean
  /** 关掉了、命令还留着的 */
  parked: CheckKey[]
}

/** Architect 这么久没提交，就提示用户可以重新通知 */
export const ARCHITECT_SLOW_MS = 10 * 60_000

export const CHECK_GATE_REASON = '合并检查还没配置好，进度见项目设置 → 合并检查'

export type CheckAction = 'cancel' | 'retry' | 'open' | 'keep'

/** 现有设置里和这一项有关的部分，给 Architect 看 */
function currentOf(cfg: CheckConfig, keys: readonly CheckKey[]): string {
  const subs = keys.some((k) => subPathOf(k) !== undefined)
  return JSON.stringify({ mergeChecks: cfg.mergeChecks ?? null, ...(subs ? { subRepos: cfg.subRepos ?? [] } : {}) }, null, 2)
}

export interface ConfigureNotice {
  entries: readonly Pick<CheckEntry, 'key' | 'ask' | 'appMerge'>[]
  cfg: CheckConfig
  /** 新项目：配置好之前任务不能合并 */
  gate: boolean
  /** 上次没成的原因和输出 */
  failed?: Pick<CheckEntry, 'reason' | 'output'>
}

/** 通知 Architect 去配置 */
export function configureNotice(n: ConfigureNotice): string {
  const names = n.entries.map((e) => `「${checkLabel(e.key)}」（${e.key}）`).join('、')
  const asks = [...new Set(n.entries.flatMap((e) => (e.ask ? [e.ask] : [])))]
  return [
    `${FLAGSHIP_EVENT} 用户要你配置${names}。先读 guide(merge-checks)，看过仓库后用 flagship_project_update 提交，要带给用户看的 summary；看不出怎么运行就问用户，不要猜。`,
    ...(asks.length > 0 ? [`用户的要求：${asks.join('；')}`] : []),
    ...(n.gate ? ['这是新项目：合并检查配置好之前，任务可以做，但不能合并。请先做这件事。'] : []),
    ...(n.entries.some((e) => e.appMerge) ? ['生效时 app 会一起打开「app 自动合并」，不用你传 appMerge。'] : []),
    ...(n.failed?.reason ? [`上次没成：${n.failed.reason}${n.failed.output ? `\n\n\`\`\`\n${n.failed.output}\n\`\`\`` : ''}`] : []),
    `现有设置：\n\`\`\`json\n${currentOf(n.cfg, n.entries.map((e) => e.key))}\n\`\`\``
  ].join('\n\n')
}
