import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import architectTpl from '../../../resources/prompts/architect.md?raw'
import commonTpl from '../../../resources/prompts/common.md?raw'
import reviewerTpl from '../../../resources/prompts/reviewer.md?raw'
import taskManagerTpl from '../../../resources/prompts/task-manager.md?raw'
import triageTpl from '../../../resources/prompts/triage.md?raw'
import monitorTpl from '../../../resources/prompts/monitor.md?raw'
import workerTpl from '../../../resources/prompts/worker.md?raw'
import { isMonitor, isWorker } from '../../shared/roles'
import { monitorLabel } from '../../shared/monitorIdentity'
import { ROLE_SWITCH_KEYS, switchOn, type RoleSwitchKey } from '../../shared/roleSwitches'
import { sessionLabel } from '../../shared/workerIdentity'
import { mergeChecksSection, type MergeChecks } from '../../shared/mergeChecks'
import { subReposSection, type SubRepoConfig } from '../../shared/subRepos'
import type { ExtraPrompts, ProjectConfig } from '../../shared/types'
import { profileSpec } from '../session/modelProvider'
import { writeFileAtomic } from '../store/atomicFile'
import { MemoryStore } from '../store/memoryStore'
import { MonitorStore } from '../monitor/monitorStore'

export interface PromptVars {
  slug: string
  /** role → 会话名（提示词只用其中**本会话自己**的名字；其他会话名一律经 agent_list 现查） */
  sessionNames: Record<string, string>
  mainBranch: string
  goal: string
  /** role → Model Provider 名（决定启动自检要上报的变量） */
  modelProviders: Record<string, string>
  /** worker 角色名（含自定义名）；缺省时只有 `worker-N` 视为 worker */
  workerRoles?: string[]
  /** monitor（监视型会话）角色名（TK-120） */
  monitorRoles?: string[]
  /** 项目级附加提示词（common / worker / 角色名 → markdown） */
  extraPrompts?: ExtraPrompts
  /** 合并前检查（TK-421）：渲染进 reviewer / worker 提示词；缺省 = 回退说明 */
  mergeChecks?: MergeChecks
  /** 登记的子仓库：只渲染进 reviewer / worker 提示词 */
  subRepos?: SubRepoConfig[]
  /** role → 对外标识（D-56）：architect / worker 为 `W-n（显示名）`，缺省用角色名 */
  identities?: Record<string, string>
  /** 角色 → memory 全文（附在提示词末尾的"你的 memory"一节；缺省视为空） */
  memories?: Record<string, string>
  /** Monitor 角色 → 当前处理要求（D-82：并入系统提示词，批次头只附版本号 v<n>；writePromptFiles 从 Monitor 存储读入） */
  monitorInstructions?: Record<string, MonitorInstructions>
  /** Monitor 角色 → 自己的数据目录（脚本与临时文件放这里，TK-660；writePromptFiles 填） */
  monitorDirs?: Record<string, string>
  /** 已打开的停用角色开关（TK-555）：决定模板里 switch-on / switch-off 段落的取舍 */
  switches?: readonly RoleSwitchKey[]
}

/** Monitor 的处理要求全文与版本号（v<n> = 历史中处理要求的旧版本数 + 1）。 */
export interface MonitorInstructions {
  version: number
  text: string
}

/** 由项目配置生成渲染提示词所需的变量（创建项目 / 打开项目 / 增删改会话时共用）。 */
export function promptVarsFor(cfg: ProjectConfig, sessionNames: Record<string, string>): PromptVars {
  const workers = cfg.sessions.filter(isWorker)
  return {
    slug: cfg.slug,
    sessionNames,
    mainBranch: cfg.mainBranch,
    goal: cfg.goal,
    modelProviders: Object.fromEntries(cfg.sessions.map((s) => [s.role, s.modelProvider])),
    workerRoles: workers.map((s) => s.role),
    monitorRoles: cfg.sessions.filter(isMonitor).map((s) => s.role),
    identities: Object.fromEntries(cfg.sessions.map((s) => [s.role, sessionLabel(s)])),
    ...(cfg.extraPrompts ? { extraPrompts: cfg.extraPrompts } : {}),
    ...(cfg.mergeChecks ? { mergeChecks: cfg.mergeChecks } : {}),
    ...(cfg.subRepos ? { subRepos: cfg.subRepos } : {}),
    switches: ROLE_SWITCH_KEYS.filter((k) => switchOn(cfg, k))
  }
}

/** 该会话 profile 涉及的全部变量（clear ∪ set），即 session_hello 必须逐个上报的键。 */
export function envKeysFor(role: string, modelProviders: Record<string, string>): string[] {
  const name = modelProviders[role]
  if (!name) throw new Error(`modelProviders 中缺少角色 ${role} 的 Model Provider`)
  const spec = profileSpec(name)
  if (!spec) throw new Error(`未知的 Model Provider：${name}（角色 ${role}）`)
  return [...new Set([...spec.clear, ...spec.setKeys])]
}

type Template = 'triage' | 'architect' | 'worker' | 'monitor' | 'reviewer' | 'task-manager'

const TEMPLATE_KINDS: readonly Template[] = ['triage', 'architect', 'worker', 'monitor', 'reviewer', 'task-manager']
const SECTION_OPEN_RE = /^<!--\s*(roles|not-roles):\s*([^>]*?)\s*-->$/
const SECTION_CLOSE_RE = /^<!--\s*\/(roles|not-roles)\s*-->$/

/**
 * 条件段落（D-82 q3）：模板里单独成行的 `<!-- roles: a,b -->` … `<!-- /roles -->` 只对列出的角色模板保留，
 * `<!-- not-roles: a -->` … `<!-- /not-roles -->` 对列出的角色去掉；标记行本身一律去掉。
 * 角色名是模板种类（triage / architect / worker / monitor / reviewer / task-manager），不是会话名。
 * 嵌套、未闭合、多余的闭合标记、不认识的角色名都抛错。
 */
export function applyRoleSections(text: string, kind: Template): string {
  const out: string[] = []
  let open: { tag: string; keep: boolean; line: number } | undefined
  const lines = text.split('\n')
  lines.forEach((raw, idx) => {
    const line = raw.trim()
    const o = SECTION_OPEN_RE.exec(line)
    if (o) {
      if (open) throw new Error(`提示词模板第 ${idx + 1} 行：条件段落不能嵌套（第 ${open.line} 行的 ${open.tag} 还没闭合）`)
      const names = o[2].split(',').map((n) => n.trim())
      const bad = names.filter((n) => !TEMPLATE_KINDS.includes(n as Template))
      if (names.length === 0 || bad.length > 0) throw new Error(`提示词模板第 ${idx + 1} 行：不认识的角色名 ${bad.join('、') || '（空）'}（可用：${TEMPLATE_KINDS.join(' / ')}）`)
      const listed = names.includes(kind)
      open = { tag: o[1], keep: o[1] === 'roles' ? listed : !listed, line: idx + 1 }
      return
    }
    const c = SECTION_CLOSE_RE.exec(line)
    if (c) {
      if (!open || open.tag !== c[1]) throw new Error(`提示词模板第 ${idx + 1} 行：多余或不匹配的闭合标记 ${line}`)
      open = undefined
      return
    }
    if (!open || open.keep) out.push(raw)
  })
  if (open) throw new Error(`提示词模板第 ${open.line} 行：条件段落 ${open.tag} 没有闭合`)
  return out.join('\n')
}

const INLINE_SWITCH_RE = /<!--on:([\w-]+)-->(.*?)<!--off-->(.*?)<!--\/-->/g

/** 行内按开关取舍（TK-557）：`<!--on:开关-->打开时的文字<!--off-->关闭时的文字<!--/-->`，可以写在开关段落里面。 */
function applyInlineSwitches(text: string, on: readonly RoleSwitchKey[]): string {
  const out = text.replace(INLINE_SWITCH_RE, (_m, name: string, a: string, b: string) => {
    const key = ROLE_SWITCH_KEYS.find((k) => k === name)
    if (!key) throw new Error(`提示词模板：不认识的开关 ${name}（可用：${ROLE_SWITCH_KEYS.join(' / ')}）`)
    return on.includes(key) ? a : b
  })
  if (/<!--(on:[^>]*|off|\/)-->/.test(out)) throw new Error('提示词模板：行内开关没有闭合或缺少 <!--off-->')
  return out
}

const SWITCH_OPEN_RE = /^<!--\s*switch-(on|off):\s*([\w-]+)\s*-->$/
const SWITCH_CLOSE_RE = /^<!--\s*\/switch\s*-->$/

/**
 * 按项目开关取舍的段落（TK-555）：单独成行的 `<!-- switch-on: <开关> -->` … `<!-- /switch -->` 只在开关打开时保留，
 * `switch-off` 只在关闭时保留；标记行一律去掉。先于角色段落处理，可以写在角色段落里面，自身不能嵌套。
 */
export function applySwitchSections(template: string, on: readonly RoleSwitchKey[] = []): string {
  const text = applyInlineSwitches(template, on)
  const out: string[] = []
  let open: { keep: boolean; line: number } | undefined
  text.split('\n').forEach((raw, idx) => {
    const line = raw.trim()
    const o = SWITCH_OPEN_RE.exec(line)
    if (o) {
      if (open) throw new Error(`提示词模板第 ${idx + 1} 行：开关段落不能嵌套（第 ${open.line} 行的还没闭合）`)
      const key = ROLE_SWITCH_KEYS.find((k) => k === o[2])
      if (!key) throw new Error(`提示词模板第 ${idx + 1} 行：不认识的开关 ${o[2]}（可用：${ROLE_SWITCH_KEYS.join(' / ')}）`)
      open = { keep: on.includes(key) === (o[1] === 'on'), line: idx + 1 }
    } else if (SWITCH_CLOSE_RE.test(line)) {
      if (!open) throw new Error(`提示词模板第 ${idx + 1} 行：多余的闭合标记 ${line}`)
      open = undefined
    } else if (!open || open.keep) out.push(raw)
  })
  if (open) throw new Error(`提示词模板第 ${open.line} 行：开关段落没有闭合`)
  return out.join('\n')
}

const TEMPLATES: Record<Template, string> = {
  triage: triageTpl,
  architect: architectTpl,
  worker: workerTpl,
  monitor: monitorTpl,
  reviewer: reviewerTpl,
  'task-manager': taskManagerTpl
}

const WORKER_RE = /^worker-\d+$/
const PLACEHOLDER_RE = /\{\{\s*([\w.-]+)\s*\}\}/g

function templateOf(role: string, vars?: PromptVars): Template {
  if (vars?.monitorRoles?.includes(role)) return 'monitor'
  if (WORKER_RE.test(role) || vars?.workerRoles?.includes(role)) return 'worker'
  if (role === 'triage' || role === 'architect' || role === 'reviewer' || role === 'task-manager') return role
  throw new Error(`没有角色 ${role} 的提示词模板`)
}

/** 用户提供的值里的 `{{` 打散，避免与占位符混淆（渲染结果保证不含 `{{`）。 */
function neutralize(v: string): string {
  return v.replace(/\{\{/g, '{ {').replace(/\}\}/g, '} }')
}

/** 把模板里的 `{{slug}}` 等占位符替换成该角色的值；无对应值或残留占位符时抛错（renderPrompt 与 guide 共用）。 */
export function fillPlaceholders(tpl: string, role: string, vars: PromptVars): string {
  const sessionName = vars.sessionNames[role]
  if (!sessionName) throw new Error(`sessionNames 中缺少角色 ${role} 的会话名`)
  const values: Record<string, string> = {
    slug: vars.slug,
    role,
    identity: vars.identities?.[role] ?? role,
    sessionName,
    mainBranch: vars.mainBranch,
    goal: vars.goal.trim() || '（未填写）',
    envKeys: envKeysFor(role, vars.modelProviders).join(' ')
  }
  const out = tpl.replace(PLACEHOLDER_RE, (_m, key: string) => {
    const v = Object.hasOwn(values, key) ? values[key] : undefined
    if (v === undefined) throw new Error(`渲染 ${role} 提示词失败：占位符 {{${key}}} 无对应值`)
    return neutralize(v)
  })
  if (out.includes('{{')) throw new Error(`渲染 ${role} 提示词失败：存在无法识别的占位符`)
  return out
}

/** common.md + 角色模板（worker-N 共用 worker.md），替换全部占位符；有未知/残留占位符时抛错。 */
export function renderPrompt(role: string, vars: PromptVars): string {
  const tplName = templateOf(role, vars)
  const tpl = applyRoleSections(applySwitchSections(`${commonTpl.trimEnd()}\n\n${TEMPLATES[tplName].trim()}\n`, vars.switches), tplName)
  const out = fillPlaceholders(tpl, role, vars)
  const instr = tplName === 'monitor' ? monitorDirSection(vars.monitorDirs?.[role]) + monitorInstructionsSection(vars.monitorInstructions?.[role]) : ''
  // 合并前检查（TK-421）：角色模板之后、本项目约定之前；只给 reviewer 与 worker
  const checks = tplName === 'reviewer' || tplName === 'worker' ? neutralize(mergeChecksSection(vars.mergeChecks, tplName, vars.switches?.includes('appMerge'))) : ''
  const subRepos = tplName === 'reviewer' || tplName === 'worker' ? neutralize(subReposSection(vars.subRepos, tplName, vars.mainBranch)) : ''
  return `${out}${instr}${checks}${subRepos}${projectSection(role, vars, tplName === 'worker')}${memorySection(role, vars.memories?.[role] ?? '')}`
}

function monitorDirSection(dir: string | undefined): string {
  return dir === undefined ? '' : `\n## 你的 Monitor 数据目录\n\n\`${neutralize(dir)}\`（\`watch.sh\`、\`instructions.md\` 在这里；需要写临时文件也只写这里）。\n`
}

/** Monitor 提示词里的"处理要求"一节（D-82 q4）：全文并入系统提示词，批次头只写「处理要求 v<n>」。 */
export function monitorInstructionsSection(instr: MonitorInstructions | undefined): string {
  if (!instr) return ''
  return `\n## 处理要求（v${instr.version}）\n\n以下是本 Monitor 当前的处理要求（来自 instructions.md）；每个批次开头只写「处理要求 v<n>」，版本与此处一致即无需再读文件。\n\n${neutralize(instr.text.trim())}\n`
}

/** 附加提示词里的保留键：不能当角色名匹配。 */
const EXTRA_GROUP_KEYS = ['common', 'worker']

/**
 * "本项目约定"：内置模板之后、memory 之前，依次拼接 common、worker（仅 worker 类会话）、角色专属。
 * 与通用规则冲突时以本节为准，但 git 纪律中的禁止项不可被覆盖。没有适用内容时不输出这一节。
 */
export function projectSection(role: string, vars: Pick<PromptVars, 'extraPrompts'>, isWorkerRole: boolean): string {
  const extra = vars.extraPrompts
  if (!extra) return ''
  const parts: Array<[string, string]> = []
  const add = (title: string, text: string | undefined): void => {
    if (text !== undefined && text.trim() !== '') parts.push([title, neutralize(text.trimEnd())])
  }
  add('通用（所有会话）', extra['common'])
  if (isWorkerRole) add('worker', extra['worker'])
  if (!EXTRA_GROUP_KEYS.includes(role)) add(`角色 \`${role}\``, extra[role])
  if (parts.length === 0) return ''
  const body = parts.map(([title, text]) => `### ${title}\n\n${text}\n`).join('\n')
  return `\n## 本项目约定（优先于上文的通用规则）\n\n以下是本项目的专属约定。**与上文通用规则冲突时以本节为准**；但 git 纪律中的禁止项——禁止 \`--no-verify\`、不做破坏性操作（\`reset --hard\`、\`push --force\`、删除他人分支等）——不可被本节覆盖；推送是否允许由本节约定决定。\n\n${body}`
}

/** 提示词末尾的"你的 memory"：让该角色的持久性指令进入系统上下文（用户内容里的 `{{` 会被打散）。 */
function memorySection(role: string, content: string): string {
  const body = content.trim() === '' ? '（目前为空）' : neutralize(content.trimEnd())
  return `\n## 你的 memory\n\n这是你（角色 \`${role}\`）的专属记忆文件，记录用户和其他会话给过你的**持久性指令与偏好**、被纠正过的做法、项目约定。**行动前以它为准**；有新的持久性指令时用 \`memory_append\` 记下，过时或冲突的条目用 \`memory_update\` 整理。\n\n${body}\n`
}

/** Monitor 非首次启动、模型 / Model Provider 未变时的初始提示（D-82 q1：不自检）。 */
export const MONITOR_NO_CHECK_PROMPT = '会话已启动：无需自检，等待 app 注入的批次；没有批次时待命。'

export const RESUME_PROMPT =
  '会话已恢复：请重新调用 session_hello 自检，然后继续未完成的工作（联系他人前先用 agent_list() 查会话名，不要凭记忆）；没有则待命。'
export const TRIAGE_RESUME_PROMPT =
  '会话已恢复：请调用 session_hello 自检，然后待命等待新的输入。不要重试之前的转发，也不要补发 route_note。'

/**
 * 会话启动时作为首条消息传给 claude 的初始提示（不得以 / 或 ! 开头）。
 * 恢复（--resume）时不再重发初始任务，只要求重新自检并继续。
 * 只按固定角色名判断（triage / architect），自定义名称的 worker 等其余角色一律走通用分支，不会因缺少模板而抛错。
 */
export function initialPromptFor(role: string, opts: { resumed: boolean; selfCheck?: boolean; monitor?: boolean } = { resumed: false }): string {
  if (opts.monitor === true && opts.selfCheck === false) return MONITOR_NO_CHECK_PROMPT
  if (opts.resumed) return role === 'triage' ? TRIAGE_RESUME_PROMPT : RESUME_PROMPT
  if (role === 'architect') {
    return '请先调用 session_hello 完成启动自检，然后根据项目目标起草/完善 docs/requirements/，并在 D-1 中列出待澄清问题（文档改动走任务分支 + merge_request）。'
  }
  return '请先调用 session_hello 完成启动自检，然后待命。'
}

/** 提示词版本：规则部分（不含末尾"你的 memory"，memory 改动另有通知机制）的内容哈希。 */
export function promptVersionOf(text: string): string {
  const i = text.lastIndexOf('\n## 你的 memory\n')
  return createHash('sha256').update(i >= 0 ? text.slice(0, i) : text).digest('hex').slice(0, 12)
}

/** 当前提示词文件的版本；文件不存在返回 undefined。 */
export async function readPromptVersion(projectDir: string, role: string): Promise<string | undefined> {
  try {
    return promptVersionOf(await readFile(promptFilePath(projectDir, role), 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

export function promptFilePath(projectDir: string, role: string): string {
  return join(projectDir, 'prompts', `${role}.md`)
}

/** 渲染并写出 `<projectDir>/prompts/<role>.md`，供 `--append-system-prompt-file` 使用。 */
export async function writePromptFiles(projectDir: string, roles: string[], vars: PromptVars): Promise<void> {
  // 每个角色的 memory 随提示词一起写入：会话启动 / 重启时它们读到最新的 memory。
  const memory = new MemoryStore(projectDir)
  const memories = Object.fromEntries(await Promise.all(roles.map(async (role) => [role, (await memory.read(role)).content] as const)))
  const monitorStore = new MonitorStore(projectDir)
  const monitorDirs = Object.fromEntries((vars.monitorRoles ?? []).map((r) => [r, monitorStore.dir(r)]))
  const { monitorInstructions, identities } = await loadMonitorPromptVars(projectDir, vars.monitorRoles ?? [], roles)
  const rendered = roles.map((role) => [role, renderPrompt(role, { ...vars, monitorDirs, memories, monitorInstructions: { ...vars.monitorInstructions, ...monitorInstructions }, identities: { ...vars.identities, ...identities } })] as const)
  await mkdir(join(projectDir, 'prompts'), { recursive: true })
  for (const [role, text] of rendered) await writeFileAtomic(promptFilePath(projectDir, role), text)
}

/** 读出 Monitor 的处理要求与对外标识 `M-n（显示名）`（存储里读不到的 Monitor 跳过，沿用调用方给的值）。 */
async function loadMonitorPromptVars(
  projectDir: string,
  monitorRoles: string[],
  roles: string[]
): Promise<{ monitorInstructions: Record<string, MonitorInstructions>; identities: Record<string, string> }> {
  const monitorInstructions: Record<string, MonitorInstructions> = {}
  const identities: Record<string, string> = {}
  const store = new MonitorStore(projectDir)
  for (const role of monitorRoles.filter((r) => roles.includes(r))) {
    try {
      const f = await store.get(role)
      const history = await store.history(role)
      monitorInstructions[role] = { version: history.filter((h) => h.kind === 'instructions').length + 1, text: f.instructions }
      identities[role] = monitorLabel(role, f.config)
    } catch {
      // 还没有存储（创建中）：沿用调用方给的值
    }
  }
  return { monitorInstructions, identities }
}
