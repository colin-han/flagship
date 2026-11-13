import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import architectTpl from '../../../resources/prompts/architect.md?raw'
import commonTpl from '../../../resources/prompts/common.md?raw'
import reviewerTpl from '../../../resources/prompts/reviewer.md?raw'
import triageTpl from '../../../resources/prompts/triage.md?raw'
import workerTpl from '../../../resources/prompts/worker.md?raw'
import { BUILTIN_PROFILES } from '../session/envProfile'
import { writeFileAtomic } from '../store/atomicFile'

export interface PromptVars {
  slug: string
  /** role → 会话名 */
  sessionNames: Record<string, string>
  mainBranch: string
  goal: string
  /** role → env profile 名（决定启动自检要上报的变量） */
  envProfiles: Record<string, string>
}

/** 该会话 profile 涉及的全部变量（clear ∪ set），即 session_hello 必须逐个上报的键。 */
export function envKeysFor(role: string, envProfiles: Record<string, string>): string[] {
  const name = envProfiles[role]
  if (!name) throw new Error(`envProfiles 中缺少角色 ${role} 的 env profile`)
  const profile = BUILTIN_PROFILES[name]
  if (!profile) throw new Error(`未知的 env profile：${name}（角色 ${role}）`)
  return [...new Set([...profile.clear, ...Object.keys(profile.set)])]
}

type Template = 'triage' | 'architect' | 'worker' | 'reviewer'

const TEMPLATES: Record<Template, string> = {
  triage: triageTpl,
  architect: architectTpl,
  worker: workerTpl,
  reviewer: reviewerTpl
}

const WORKER_RE = /^worker-\d+$/
const PLACEHOLDER_RE = /\{\{\s*([\w.-]+)\s*\}\}/g

function templateOf(role: string): Template {
  if (WORKER_RE.test(role)) return 'worker'
  if (role === 'triage' || role === 'architect' || role === 'reviewer') return role
  throw new Error(`没有角色 ${role} 的提示词模板`)
}

/** 用户提供的值里的 `{{` 打散，避免与占位符混淆（渲染结果保证不含 `{{`）。 */
function neutralize(v: string): string {
  return v.replace(/\{\{/g, '{ {').replace(/\}\}/g, '} }')
}

/** common.md + 角色模板（worker-N 共用 worker.md），替换全部占位符；有未知/残留占位符时抛错。 */
export function renderPrompt(role: string, vars: PromptVars): string {
  const tpl = `${commonTpl.trimEnd()}\n\n${TEMPLATES[templateOf(role)].trim()}\n`
  const sessionName = vars.sessionNames[role]
  if (!sessionName) throw new Error(`sessionNames 中缺少角色 ${role} 的会话名`)
  const roster = Object.entries(vars.sessionNames)
    .map(([r, name]) => `- ${r}：\`${name}\``)
    .join('\n')
  const values: Record<string, string> = {
    slug: vars.slug,
    role,
    sessionName,
    mainBranch: vars.mainBranch,
    goal: vars.goal.trim() || '（未填写）',
    roster,
    envKeys: envKeysFor(role, vars.envProfiles).join(' ')
  }
  const out = tpl.replace(PLACEHOLDER_RE, (_m, key: string) => {
    let v: string | undefined
    if (key.startsWith('sessionNames.')) v = vars.sessionNames[key.slice('sessionNames.'.length)]
    else if (Object.hasOwn(values, key)) v = values[key]
    if (v === undefined) throw new Error(`渲染 ${role} 提示词失败：占位符 {{${key}}} 无对应值`)
    return neutralize(v)
  })
  if (out.includes('{{')) throw new Error(`渲染 ${role} 提示词失败：存在无法识别的占位符`)
  return out
}

export const RESUME_PROMPT =
  '会话已恢复：请重新调用 session_hello 自检，然后继续未完成的工作（只通过团队名单中的会话联系他人）；没有则待命。'
export const TRIAGE_RESUME_PROMPT =
  '会话已恢复：请调用 session_hello 自检，然后待命等待新的输入。不要重试之前的转发，也不要补发 route_note。'

/**
 * 会话启动时作为首条消息传给 claude 的初始提示（不得以 / 或 ! 开头）。
 * 恢复（--resume）时不再重发初始任务，只要求重新自检并继续。
 */
export function initialPromptFor(role: string, opts: { resumed: boolean } = { resumed: false }): string {
  const tpl = templateOf(role)
  if (opts.resumed) return tpl === 'triage' ? TRIAGE_RESUME_PROMPT : RESUME_PROMPT
  if (tpl === 'architect') {
    return '请先调用 session_hello 完成启动自检，然后根据项目目标起草/完善 docs/requirements/，并在 D-1 中列出待澄清问题（文档改动走任务分支 + merge_request）。'
  }
  return '请先调用 session_hello 完成启动自检，然后待命。'
}

export function promptFilePath(projectDir: string, role: string): string {
  return join(projectDir, 'prompts', `${role}.md`)
}

/** 渲染并写出 `<projectDir>/prompts/<role>.md`，供 `--append-system-prompt-file` 使用。 */
export async function writePromptFiles(projectDir: string, roles: string[], vars: PromptVars): Promise<void> {
  const rendered = roles.map((role) => [role, renderPrompt(role, vars)] as const)
  await mkdir(join(projectDir, 'prompts'), { recursive: true })
  for (const [role, text] of rendered) await writeFileAtomic(promptFilePath(projectDir, role), text)
}
