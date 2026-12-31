import type { FullTestCommand, FullTestConfig, MergeCheckTier, MergeChecks, QuickChecks, VerifyConfig, VerifyTestGroup } from './mergeChecks'

/**
 * 合并检查有哪些字段（docs/requirements/domain-models.md 模型 7）：唯一一份。
 * 校验（normalizeMergeChecks）认哪些字段、MCP 工具的参数和给 agent 的说明都从这里得出；
 * 和 `MergeChecks` 类型对不上时类型检查失败。
 */
export type FieldKind =
  | { type: 'text' | 'flag' | 'slot' | 'lines' }
  | { type: 'object' | 'list'; fields: FieldTable }
export type FieldSpec = FieldKind & {
  /** 给 agent 看的说明 */
  desc: string
  optional?: true
}
export type FieldTable = Readonly<Record<string, FieldSpec>>
/** 类型里的每个字段都要列出，可选与否也要一致 */
type FieldsOf<T> = { readonly [K in keyof Required<T>]: undefined extends T[K] ? FieldSpec & { optional: true } : FieldSpec & { optional?: never } }

const TIER = {
  name: { type: 'text', desc: '档名，不能重复' },
  when: { type: 'lines', desc: '匹配规则（glob，相对仓库根目录），至少一条' },
  commands: { type: 'lines', desc: '这一档的命令；空 = 不跑检查直接合并' }
} as const satisfies FieldsOf<MergeCheckTier>

const FULL_COMMAND = {
  run: { type: 'text', desc: '命令' },
  retry: { type: 'text', optional: true, desc: '只重跑失败测试的命令，{files} 换成失败的测试文件；不填就重跑整条命令' }
} as const satisfies FieldsOf<FullTestCommand>

const FULL = {
  commands: { type: 'list', fields: FULL_COMMAND, desc: '按顺序执行，至少一条' },
  nightly: { type: 'flag', optional: true, desc: '每晚自动跑，默认关闭' },
  nightlyAt: { type: 'text', optional: true, desc: '每晚几点，HH:mm（本机时区），默认 20:00' },
  autoRelease: { type: 'flag', optional: true, desc: '每晚通过后自动发布测过的提交，默认关闭；要同时打开 nightly，项目要有支持 --commit 的 scripts/release.sh' }
} as const satisfies FieldsOf<FullTestConfig>

const GROUP = {
  name: { type: 'text', desc: '名称，如「单元测试」' },
  files: { type: 'lines', desc: '哪些文件是这组的测试（glob）' },
  run: { type: 'text', desc: '运行选中文件的命令，要有 {files}' }
} as const satisfies FieldsOf<VerifyTestGroup>

const VERIFY = {
  enabled: { type: 'flag', optional: true, desc: '打开，默认关闭；要先打开「app 自动合并」' },
  required: { type: 'lines', desc: '验证通过后合并时仍要跑的命令（lint、类型检查等），至少一条' },
  groups: { type: 'list', fields: GROUP, desc: '可选的测试，至少一组' },
  reference: { type: 'text', optional: true, desc: '列出现有规则会选哪些测试的命令，输出每行一个文件，只作参考' },
  slot: { type: 'slot', optional: true, desc: '验证 agent 的模型槽位，默认 reviewer' }
} as const satisfies FieldsOf<VerifyConfig>

const QUICK = {
  commands: { type: 'lines', optional: true, desc: '直改检查，{files} 换成改动的文件' },
  testCommand: { type: 'text', optional: true, desc: '运行单元测试的命令，{files} 换成改动的测试文件' },
  testFiles: { type: 'lines', optional: true, desc: '哪些文件是单元测试（glob），不填按常见写法' }
} as const satisfies FieldsOf<QuickChecks>

export const MERGE_CHECK_FIELDS = {
  commands: { type: 'lines', desc: '每次合并前跑的检查（默认档）：按顺序执行，任一失败即打回。至少一条；只设 full 或 quick 时可以是空数组' },
  tiers: { type: 'list', optional: true, fields: TIER, desc: '分档：改动的文件全部命中某一档的规则时改用那一档的命令，按顺序取第一个命中的' },
  full: { type: 'object', optional: true, fields: FULL, desc: '全量测试：由 app 在单独的目录里测主工作分支，阶段完成前自动跑，也可以手动开始' },
  verify: { type: 'object', optional: true, fields: VERIFY, desc: '合并前验证：任务请求合并后，验证 agent 按改动选测试，由 app 在单独的目录里运行' },
  notes: { type: 'text', optional: true, desc: '补充说明（markdown），写进 worker 的提示词' },
  quick: { type: 'object', optional: true, fields: QUICK, desc: '小改动直改的检查，由 app 执行' }
} as const satisfies FieldsOf<MergeChecks>

/** 某一层允许的字段名，如 `keysAt('full')`、`keysAt('full', 'commands')`；不传 = 最外层 */
export function mergeCheckKeys(...at: string[]): string[] {
  let table: FieldTable = MERGE_CHECK_FIELDS
  for (const k of at) {
    const f = table[k]
    if (!f || !('fields' in f)) throw new Error(`合并检查没有 ${at.join('.')} 这一层`)
    table = f.fields
  }
  return Object.keys(table)
}

/** 工具参数的总说明；各字段的说明跟着字段走 */
export const MERGE_CHECKS_DESC = '合并前检查。整体替换：改一项时把其余的一起传。{files} 不能写在引号里（文件名已经转义）。null = 清除'
