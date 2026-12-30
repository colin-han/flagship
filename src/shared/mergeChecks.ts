import { DEFAULT_NIGHTLY_AT } from './fullTest'
import { isModelSlot, type ModelSlot } from './modelProfiles'
import { filesPlaceholderQuoted, fillFiles } from './review/quickChange'
import { globToRegExp } from './review/reviewDiff'

/**
 * 合并前检查（D-81 q1 / TK-421）：项目设置里声明的检查命令与分档，渲染进 reviewer / worker 的提示词。
 * 没设置时提示词回退到「读仓库 CLAUDE.md 的『合并前必须通过的检查』」。
 */

/** 分档：任务分支改动的文件**全部**命中 `when` 里的某个 glob 时，改用这一档的命令。 */
export interface MergeCheckTier {
  /** 档名（如 docs-only），项目内唯一 */
  name: string
  /** glob 列表（相对仓库根目录）：`*` 匹配不含 `/` 的任意字符，`**` 匹配任意多层目录 */
  when: string[]
  /** 这一档按顺序执行的命令；空 = 这一档不跑检查，直接合并 */
  commands: string[]
}

/** 全量测试的一条命令。 */
export interface FullTestCommand {
  run: string
  /** 只重跑失败的测试文件，`{files}` 换成文件列表；不设 = 失败时重跑整条命令 */
  retry?: string
}

/**
 * 全量测试（§6）：由 app 在单独的目录里测主工作分支的一个提交，不进提示词。
 * 每晚（要打开）、阶段完成前、用户手动触发；稳定失败时建 P0 修复任务，修好前不能发布。
 */
export interface FullTestConfig {
  /** 按顺序执行的命令；至少一条 */
  commands: FullTestCommand[]
  /** 每晚运行；不设 = 关闭 */
  nightly?: boolean
  /** 每晚几点（HH:mm，本机时区）；不设 = 20:00 */
  nightlyAt?: string
  /** 每晚通过后自动发布测过的提交；不设 = 关闭 */
  autoRelease?: boolean
}

/** 一组可以单独运行的测试。 */
export interface VerifyTestGroup {
  name: string
  /** 哪些文件是这组的测试（glob） */
  files: string[]
  /** 运行选中的文件，`{files}` 换成文件列表 */
  run: string
}

/** 合并前验证（§7）：验证 agent 按改动选测试、由 app 运行；要先打开「app 自动合并」。 */
export interface VerifyConfig {
  enabled?: boolean
  /** 验证通过后，合并时仍要跑的命令（lint、类型检查等）；至少一条 */
  required: string[]
  /** 可选的测试；至少一组 */
  groups: VerifyTestGroup[]
  /** 列出现有规则会选哪些测试的命令：输出里每行一个测试文件，只作参考 */
  reference?: string
  /** 验证 agent 用哪个模型槽位；不设 = reviewer */
  slot?: ModelSlot
}

/** 小改动直改的检查（D-122，docs/requirements/quick-change.md §5）：由 app 执行，不进提示词。命令里的 `{files}` 换成相关文件。 */
export interface QuickChecks {
  /** 直改检查：按顺序执行，任一失败就不能合入；不设 = 不检查 */
  commands?: string[]
  /** 运行单元测试的命令：改了或新增了单元测试时一定运行；不设 = 由 Architect 每次给出 */
  testCommand?: string
  /** 哪些文件是单元测试（glob）；不设 = 常见写法 */
  testFiles?: string[]
}

export interface MergeChecks {
  /** 默认档：按顺序执行，任一失败即打回；至少一条（只设了直改检查或全量测试时可以为空 = 没有声明合并前检查） */
  commands: string[]
  /** 分档：按顺序匹配，第一个命中的档生效；都不命中用默认档 */
  tiers?: MergeCheckTier[]
  /** 全量测试；不设 = 不跑 */
  full?: FullTestConfig
  /** 合并前验证；不设 = 不用 */
  verify?: VerifyConfig
  /** 补充说明（markdown，如 e2e 的触发条件） */
  notes?: string
  quick?: QuickChecks
}

export const MERGE_CHECK_LIMITS = {
  commands: 20,
  commandLength: 500,
  tiers: 10,
  globs: 20,
  globLength: 200,
  tierName: 40,
  notes: 4000
} as const

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function checkKeys(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new Error(`${where}含未知字段 ${k}`)
}

/** 单行、非空、不超长的字符串列表（逐项 trim）。 */
function lines(v: unknown, where: string, max: number, maxLength: number, allowEmpty: boolean): string[] {
  if (!Array.isArray(v)) throw new Error(`${where}必须是字符串数组`)
  if (!allowEmpty && v.length === 0) throw new Error(`${where}至少要有一条`)
  if (v.length > max) throw new Error(`${where}最多 ${max} 条`)
  return v.map((x, i) => {
    if (typeof x !== 'string') throw new Error(`${where}第 ${i + 1} 条必须是字符串`)
    const s = x.trim()
    if (s === '') throw new Error(`${where}第 ${i + 1} 条为空`)
    if (/[\r\n\0]/.test(s)) throw new Error(`${where}第 ${i + 1} 条必须是单行`)
    if (s.length > maxLength) throw new Error(`${where}第 ${i + 1} 条超过 ${maxLength} 字符`)
    return s
  })
}

/**
 * 校验并规整合并检查：命令 / glob 逐项 trim；空的 tiers、空白 notes 省略。不合法抛错（中文原因）。
 * `undefined` / `null` 视为未设置，返回 undefined。
 */
export function normalizeMergeChecks(input: unknown): MergeChecks | undefined {
  if (input === undefined || input === null) return undefined
  if (!isObject(input)) throw new Error('合并检查必须是对象')
  const raw = migrateStressChecks(input) ?? input
  checkKeys(raw, ['commands', 'tiers', 'full', 'verify', 'notes', 'quick'], '合并检查')
  const L = MERGE_CHECK_LIMITS
  const quick = normalizeQuick(raw['quick'])
  const full = normalizeFullTest(raw['full'])
  // 只设了直改检查或全量测试：默认命令可以为空（合并前检查仍按「没设置」处理）
  const noMerge = (quick !== undefined || full !== undefined) && ['tiers', 'verify', 'notes'].every((k) => raw[k] === undefined || raw[k] === null)
  const commands = lines(raw['commands'] ?? (noMerge ? [] : undefined), '合并检查的默认命令', L.commands, L.commandLength, noMerge)
  const out: MergeChecks = { commands }
  const tiersRaw = raw['tiers']
  if (tiersRaw !== undefined) {
    if (!Array.isArray(tiersRaw)) throw new Error('合并检查的分档必须是数组')
    if (tiersRaw.length > L.tiers) throw new Error(`合并检查最多 ${L.tiers} 个分档`)
    const names = new Set<string>()
    const tiers = tiersRaw.map((t, i): MergeCheckTier => {
      const where = `合并检查第 ${i + 1} 个分档`
      if (!isObject(t)) throw new Error(`${where}必须是对象`)
      checkKeys(t, ['name', 'when', 'commands'], where)
      const name = typeof t['name'] === 'string' ? t['name'].trim() : ''
      if (name === '') throw new Error(`${where}缺少名称`)
      if (name.length > L.tierName || /[\r\n\0]/.test(name)) throw new Error(`${where}的名称必须是单行且不超过 ${L.tierName} 字符`)
      const key = name.toLowerCase()
      if (names.has(key)) throw new Error(`合并检查的分档名称重复：${name}`)
      names.add(key)
      return {
        name,
        when: lines(t['when'], `分档「${name}」的匹配规则`, L.globs, L.globLength, false),
        commands: lines(t['commands'] ?? [], `分档「${name}」的命令`, L.commands, L.commandLength, true)
      }
    })
    if (tiers.length > 0) out.tiers = tiers
  }
  if (full) out.full = full
  const verify = normalizeVerify(raw['verify'])
  if (verify) out.verify = verify
  const notes = raw['notes']
  if (notes !== undefined) {
    if (typeof notes !== 'string') throw new Error('合并检查的补充说明必须是字符串')
    if (notes.length > L.notes) throw new Error(`合并检查的补充说明超过 ${L.notes} 字符`)
    if (notes.trim() !== '') out.notes = notes.trimEnd()
  }
  if (quick) out.quick = quick
  return out
}

/** 旧配置的压力段命令原样改作全量测试命令，每晚运行保持关闭；不需要迁移返回 undefined。 */
export function migrateStressChecks(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!('stress' in raw)) return undefined
  const { stress, ...rest } = raw
  const commands = isObject(stress) && Array.isArray(stress['commands']) ? stress['commands'] : []
  return rest['full'] === undefined && commands.length > 0 ? { ...rest, full: { commands: commands.map((run: unknown) => ({ run })) } } : rest
}

function normalizeFullTest(raw: unknown): FullTestConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isObject(raw)) throw new Error('全量测试必须是对象')
  checkKeys(raw, ['commands', 'nightly', 'nightlyAt', 'autoRelease'], '全量测试')
  const L = MERGE_CHECK_LIMITS
  const list = raw['commands']
  if (!Array.isArray(list) || list.length === 0) throw new Error('全量测试的命令至少要有一条')
  if (list.length > L.commands) throw new Error(`全量测试的命令最多 ${L.commands} 条`)
  const commands = list.map((c: unknown, i): FullTestCommand => {
    const where = `全量测试第 ${i + 1} 条命令`
    if (!isObject(c)) throw new Error(`${where}必须是对象`)
    checkKeys(c, ['run', 'retry'], where)
    const [run] = lines([c['run']], where, 1, L.commandLength, false)
    if (c['retry'] === undefined || c['retry'] === null || c['retry'] === '') return { run }
    const [retry] = lines([c['retry']], `${where}的重跑命令`, 1, L.commandLength, false)
    if (!retry.includes('{files}')) throw new Error(`${where}的重跑命令里要有 {files}（换成失败的测试文件）`)
    if (filesPlaceholderQuoted(retry)) throw new Error(`{files} 不能写在引号里（文件名已经转义过）：${retry}`)
    return { run, retry }
  })
  const at = raw['nightlyAt']
  if (at !== undefined && at !== null && (typeof at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(at))) throw new Error('每晚运行的时间必须是 HH:mm，如 20:00')
  if (raw['nightly'] !== undefined && raw['nightly'] !== null && typeof raw['nightly'] !== 'boolean') throw new Error('每晚运行必须是 true 或 false')
  const auto = raw['autoRelease']
  if (auto !== undefined && auto !== null && typeof auto !== 'boolean') throw new Error('自动发布必须是 true 或 false')
  if (auto === true && raw['nightly'] !== true) throw new Error('自动发布只由每晚那次全量测试触发，要同时打开「每晚自动运行」')
  return { commands, ...(raw['nightly'] === true ? { nightly: true } : {}), ...(typeof at === 'string' && at !== DEFAULT_NIGHTLY_AT ? { nightlyAt: at } : {}), ...(auto === true ? { autoRelease: true } : {}) }
}

function normalizeVerify(raw: unknown): VerifyConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isObject(raw)) throw new Error('合并前验证必须是对象')
  checkKeys(raw, ['enabled', 'required', 'groups', 'reference', 'slot'], '合并前验证')
  const L = MERGE_CHECK_LIMITS
  const required = lines(raw['required'], '验证通过后仍要跑的命令', L.commands, L.commandLength, false)
  const list = raw['groups']
  if (!Array.isArray(list) || list.length === 0) throw new Error('合并前验证至少要有一组测试')
  if (list.length > L.tiers) throw new Error(`合并前验证最多 ${L.tiers} 组测试`)
  const names = new Set<string>()
  const groups = list.map((g: unknown, i): VerifyTestGroup => {
    const where = `合并前验证第 ${i + 1} 组测试`
    if (!isObject(g)) throw new Error(`${where}必须是对象`)
    checkKeys(g, ['name', 'files', 'run'], where)
    const [name] = lines([g['name']], `${where}的名称`, 1, L.tierName, false)
    if (names.has(name)) throw new Error(`合并前验证的测试组重名：${name}`)
    names.add(name)
    const files = lines(g['files'], `${where}的文件规则`, L.globs, L.globLength, false)
    const [run] = lines([g['run']], `${where}的命令`, 1, L.commandLength, false)
    if (!run.includes('{files}')) throw new Error(`${where}的命令里要有 {files}（换成选中的测试文件）`)
    if (filesPlaceholderQuoted(run)) throw new Error(`{files} 不能写在引号里（文件名已经转义过）：${run}`)
    return { name, files, run }
  })
  const { enabled, reference, slot } = raw
  if (enabled !== undefined && enabled !== null && typeof enabled !== 'boolean') throw new Error('合并前验证的开关必须是 true 或 false')
  if (slot !== undefined && slot !== null && !isModelSlot(slot)) throw new Error('合并前验证的模型槽位不合法')
  const ref = reference === undefined || reference === null || reference === '' ? undefined : lines([reference], '合并前验证的参考命令', 1, L.commandLength, false)[0]
  return { ...(enabled === true ? { enabled } : {}), required, groups, ...(ref !== undefined ? { reference: ref } : {}), ...(isModelSlot(slot) ? { slot } : {}) }
}

/** 直改检查：全部为空返回 undefined。 */
function normalizeQuick(raw: unknown): QuickChecks | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isObject(raw)) throw new Error('直改检查必须是对象')
  checkKeys(raw, ['commands', 'testCommand', 'testFiles'], '直改检查')
  const L = MERGE_CHECK_LIMITS
  const commands = lines(raw['commands'] ?? [], '直改检查', L.commands, L.commandLength, true)
  const test = raw['testCommand'] ?? ''
  if (typeof test !== 'string') throw new Error('单元测试命令必须是字符串')
  const testCommand = test.trim() === '' ? undefined : lines([test], '单元测试命令', 1, L.commandLength, false)[0]
  const testFiles = lines(raw['testFiles'] ?? [], '单元测试文件规则', L.globs, L.globLength, true)
  for (const c of [...commands, ...(testCommand !== undefined ? [testCommand] : [])]) {
    if (filesPlaceholderQuoted(c)) throw new Error(`{files} 不能写在引号里（文件名已经转义过）：${c}`)
  }
  if (commands.length === 0 && testCommand === undefined && testFiles.length === 0) return undefined
  return { ...(commands.length > 0 ? { commands } : {}), ...(testCommand !== undefined ? { testCommand } : {}), ...(testFiles.length > 0 ? { testFiles } : {}) }
}

/** 把主工作分支同步进父任务分支后跑的检查：直改检查就是 lint 和类型检查；没设就按改动选档。 */
export function syncCheckCommands(mc: MergeChecks | undefined, files: readonly string[]): readonly string[] {
  const quick = mc?.quick?.commands
  if (quick?.length) return quick.map((c) => fillFiles(c, files))
  return (tierOf(mc, files) ?? mc)?.commands ?? []
}

/** 改动的文件命中哪一档；undefined = 默认档。 */
export const tierOf = (mc: MergeChecks | undefined, files: readonly string[]): MergeCheckTier | undefined =>
  files.length === 0 ? undefined : mc?.tiers?.find((t) => files.every((f) => t.when.some((g) => globToRegExp(g).test(f))))

/** 代码块：围栏比内容里最长的连续反引号多一个（至少 3 个），命令里有反引号也不会提前闭合。 */
function codeBlock(cmds: readonly string[]): string {
  const longest = Math.max(0, ...cmds.map((c) => Math.max(0, ...(c.match(/`+/g) ?? []).map((m) => m.length))))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}\n${cmds.join('\n')}\n${fence}`
}

function inlineCode(s: string): string {
  const longest = Math.max(0, ...(s.match(/`+/g) ?? []).map((m) => m.length))
  const tick = '`'.repeat(longest + 1)
  return longest > 0 ? `${tick} ${s} ${tick}` : `${tick}${s}${tick}`
}

/** 命令、分档、说明的正文（reviewer 与 worker 共用）。 */
function checksBody(mc: MergeChecks): string {
  const parts: string[] = []
  if (mc.tiers && mc.tiers.length > 0) {
    parts.push(
      '**怎么选档**：用 `git diff --name-only <主工作分支>...<任务分支>` 列出任务分支改动的文件，按下面的顺序逐个看分档，第一个「改动文件**全部**命中它的某条规则」的档就用它的命令；都不满足用默认档。规则相对仓库根目录：`*` 匹配不含 `/` 的任意字符，`**` 匹配任意多层目录（如 `docs/**`、`**/*.md`）。'
    )
    for (const t of mc.tiers) {
      const rule = t.when.map(inlineCode).join('、')
      parts.push(`**分档「${t.name}」**：改动文件全部匹配 ${rule} 时使用。\n\n${t.commands.length > 0 ? codeBlock(t.commands) : '（这一档不跑检查，直接合并）'}`)
    }
    parts.push(`**默认档**：\n\n${codeBlock(mc.commands)}`)
  } else {
    parts.push(codeBlock(mc.commands))
  }
  if (mc.notes) parts.push(`**补充说明**：\n\n${mc.notes}`)
  return parts.join('\n\n')
}

const NOT_DECLARED_REVIEWER =
  '本项目**未声明**合并前检查：读仓库 `CLAUDE.md`（根目录及相关子目录）里的「合并前必须通过的检查」一节，按它执行；仍然没有就只做合并、不跑检查，并在 `merge_result` 的 `note` 里注明「项目未声明合并前检查，未跑检查」。'

const NOT_DECLARED_WORKER =
  '本项目**未声明**合并前检查：按仓库 `CLAUDE.md` 里的「合并前必须通过的检查」在任务分支上先跑一遍；没有这一节就按仓库惯例跑 lint 和测试。'

/** 打开合并前验证后，worker 提交前要跑什么。 */
function verifySection(mc: MergeChecks, v: VerifyConfig): string {
  const tiers = mc.tiers?.length ? '改动文件全部命中下面某个分档的，不经过验证，按那一档的命令检查；提交前先跑一遍。\n\n' : ''
  return [
    '本项目打开了**合并前验证**：`merge_request` 后，验证 agent 按你的改动选测试，app 在单独的目录里运行。失败的重跑一次，仍失败就打回给你；通过后合并时只跑必跑命令。',
    `**提交 \`merge_request\` 之前**，在任务分支上跑：\n\n1. 必跑命令：\n\n${codeBlock(v.required)}\n\n2. 你新增、改过的测试，以及你知道会受影响的测试。`,
    `不用跑下面的默认档：它只在验证没做成时由 app 执行。在任务进展里写清改了哪些行为、跑过哪些测试，验证 agent 会参考。`,
    `${tiers}${checksBody(mc)}`
  ].join('\n\n')
}

/**
 * 提示词里的「## 合并前检查（项目设置）」一节（以 `\n` 开头，便于直接拼接）。
 * reviewer：在自己 worktree 的临时分支上按档执行、任一失败即打回；worker：提交 merge_request 前在任务分支上先跑同样的检查。
 */
export function mergeChecksSection(mc: MergeChecks | undefined, audience: 'reviewer' | 'worker', byApp = false): string {
  const head = '\n## 合并前检查（项目设置）\n\n'
  if (!mc || mc.commands.length === 0) return `${head}${audience === 'reviewer' ? NOT_DECLARED_REVIEWER : NOT_DECLARED_WORKER}\n`
  if (audience === 'worker' && byApp && mc.verify?.enabled) return `${head}${verifySection(mc, mc.verify)}\n`
  const lead =
    audience === 'reviewer'
      ? '本项目在项目设置里声明了合并前检查，**以本节为准**（仓库 `CLAUDE.md` 里的同类说明与本节冲突时，以本节为准）。在你的 worktree 的临时分支上（合并已暂存）按选中的档**按顺序**执行，任一命令失败即打回。'
      : (byApp ? 'app' : 'reviewer') + ' 合并前会按下面的检查执行，任一失败即打回。提交 `merge_request` 之前，先在自己的任务分支上按同样的分档跑一遍，全部通过再提交。'
  return `${head}${lead}\n\n${checksBody(mc)}\n`
}
