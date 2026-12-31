import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolvePathInput } from './project/pathInput'
import { validSource } from '../shared/externalMessages'
import { isCopyablePng } from '../shared/copyImage'
import { isAbsolute } from 'node:path'
import { BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { IPC } from '../shared/ipc'
import type { ProjectConfig } from '../shared/types'
import type { AppController } from './appController'
import { isKnownProfile } from './session/modelProvider'
import { ICON_FILE_EXTS, normalizeIcon } from '../shared/projectIcon'
import { CHECK_ITEM_IDS, isCheckKey, type CheckKey } from '../shared/checkSetup'
import { normalizeMergeChecks } from '../shared/mergeChecks'
import { MAX_SUB_REPOS } from '../shared/subRepos'
import { defaultSessions, validateSlug } from './store/projectStore'
import { settingsPatch } from './settingsPatchSchema'
import { readSetupChat } from './project/setupChatLog'
import { MODEL_SLOTS } from '../shared/modelProfiles'
import { MENU_COMMAND_IDS } from '../shared/commandCatalog'
import { SEARCH_TABS } from '../shared/search'
import { parsePortableField, type PortableExtraKey, type PortableProjectSettings } from '../shared/projectSettingsFile'
import { disabledSessionPlugins } from '../shared/sessionPlugins'
import { scanSkills, SkillCache } from './skills/scanSkills'
import { integrationLocationOf } from './git/integrationDir'
import { defaultGit } from './update/selfUpdate'

// ---- 入参校验：renderer 传来的一切都视为不可信 ----

const costRange = z.object({ from: z.string().max(40).optional(), to: z.string().max(40).optional() }).strict()
const costSlug = z.string().min(1).max(64)
const costSummaryQuery = z.object({ range: costRange, projects: z.array(costSlug).max(100).optional() }).strict()
const costByTaskQuery = z.object({ range: costRange, project: costSlug.optional() }).strict()
const runStatsQuery = z.object({ projects: z.array(costSlug).max(100).optional(), granularity: z.enum(['hour', 'day']), days: z.number().int().min(1).max(366), excludeInferred: z.boolean(), deductSleep: z.boolean() }).strict()
const costTimelineQuery = z
  .object({ range: costRange, groupBy: z.enum(['day', 'hour']), project: costSlug.optional(), series: z.enum(['total', 'project', 'module', 'agent']), expandWorkers: z.boolean().optional() })
  .strict()

const costRealtimeQuery = z
  .object({ range: z.enum(['6h', '24h', '3d']), series: z.enum(['total', 'project', 'agent']), projects: z.array(costSlug).max(100).optional() })
  .strict()

const MAX_TEXT = 1_000_000
const absPath = z
  .string()
  .min(1)
  .refine((p) => isAbsolute(p), '必须是绝对路径')
// 角色名进入会话名与文件路径（prompts/<role>.md）
const role = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, '角色名只能包含小写字母、数字、连字符')
// 作为独立参数传给 claude --model：禁止以 - 开头，避免被当作选项
const model = z.string().regex(/^[A-Za-z0-9][\w.:[\]-]{0,99}$/, '模型名不合法')
const sessionConfig = z
  .object({
    role,
    model,
    cwd: z.enum(['repo', 'worktree', 'integration']),
    modelProvider: z.string().refine((p) => isKnownProfile(p), '未知的 Model Provider'),
    profileSlot: z.enum(MODEL_SLOTS).optional()
  })
  .strict()
export const worktreeSetup = z
  .object({
    command: z
      .string()
      .trim()
      .min(1, 'worktree 初始化命令不能为空')
      .max(500)
      .refine((c) => !/[\r\n\0]/.test(c), '命令必须是单行'),
    timeoutSec: z.number().int().min(1).max(86_400).optional()
  })
  .strict()
// 合并前检查（TK-421）：结构与限制由共享的 normalizeMergeChecks 校验，规整后的值入库
const checkKey = z.custom<CheckKey>((v) => typeof v === 'string' && isCheckKey(v), '没有这一项')
const mergeChecksSchema = z.unknown().transform((v, ctx) => {
  try {
    const mc = normalizeMergeChecks(v)
    if (mc) return mc
    ctx.addIssue({ code: 'custom', message: '合并检查不能为空' })
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : String(e) })
  }
  return z.NEVER
})
const projectIconSchema = z
  .union([
    z.object({ kind: z.literal('library').optional(), name: z.string().max(64), color: z.string().max(16) }).strict(),
    z.object({ kind: z.literal('file'), path: z.string().max(500) }).strict()
  ])
  .refine((i) => !normalizeIcon(i).warn, '图标不合法：图标名 / 颜色不在图标库 / 预设中，或仓库文件路径不合法')
// 内容的规则由 normalizeSubRepos 校验；哪些能加、能移除由 SubRepoRegistry.planEdit 判断
const subRepoPath = z.string().min(1).max(500)
const remoteName = z.string().max(200)
const subReposSchema = z.array(z.object({ path: subRepoPath, manual: z.literal(true).optional(), checks: z.union([z.literal('none'), z.array(z.string().max(1000)).max(50)]).optional(), landing: z.literal('rebase').optional(), remote: remoteName.optional() }).strict()).max(MAX_SUB_REPOS)
const autoHibernateSchema = z.object({ enabled: z.boolean().optional(), idleMin: z.number().int().min(1).max(24 * 60).optional() }).strict()
const projectSettingsPatch = z
  .object({
    name: z.string().trim().min(1, '项目名称不能为空').max(200).optional(),
    goal: z.string().max(MAX_TEXT).optional(),
    releaseBranch: z.string().trim().max(200).nullable().optional(),
    icon: projectIconSchema.nullable().optional(),
    themeColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, '主题色必须是 #rrggbb').nullable().optional(),
    worktreeSetup: worktreeSetup.nullable().optional(),
    mergeChecks: mergeChecksSchema.nullable().optional(),
    extraPrompts: z.record(z.string(), z.string().max(20_000)).nullable().optional(),
    autoHibernate: autoHibernateSchema.nullable().optional(),
    modelProfile: z.string().trim().max(100).nullable().optional(),
    artifactDir: z.string().trim().max(500).nullable().optional(),
    directToArchitect: z.boolean().nullable().optional(),
    appMerge: z.boolean().nullable().optional(),
    pushAfterMerge: z.boolean().nullable().optional(),
    subRepos: subReposSchema.nullable().optional(),
    research: z.boolean().nullable().optional(),
    researchSlot: z.enum(MODEL_SLOTS).nullable().optional()
  })
  .strict()
/** 一个可移植字段（主题色 / Artifact 目录 / 附加提示词 / 自动休眠 / 会话列表）：用设置文件的解析规则校验并规整。 */
function portableField<K extends PortableExtraKey>(key: K): z.ZodType<NonNullable<PortableProjectSettings[K]>> {
  return z.unknown().transform((v, ctx) => {
    try {
      return parsePortableField(key, v)
    } catch (e) {
      ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : String(e) })
      return z.NEVER
    }
  })
}
const attachmentList = z.array(z.object({ n: z.number().int().min(1), path: z.string().min(1).max(2000), mime: z.string().max(100) }).strict()).max(20)
// IPC 传来的二进制：Electron 反序列化为 Uint8Array（Buffer 是其子类）。
const binary = z.custom<Uint8Array>((v) => v instanceof Uint8Array, '必须是二进制数据')
const loginActionSchema = z.object({ action: z.enum(['start', 'later', 'cancel', 'relogin', 'restart', 'ignore']), profile: z.string().min(1).max(100), runner: z.string().max(200).optional() }).transform((a, ctx) => {
  if (a.action === 'start') {
    if (!a.runner) {
      ctx.addIssue({ code: 'custom', message: 'start 需要 runner' })
      return z.NEVER
    }
    return { action: 'start' as const, profile: a.profile, runner: a.runner }
  }
  return { action: a.action, profile: a.profile }
})
const restartOpts = z
  .object({
    scope: z.union([z.object({ kind: z.literal('all') }).strict(), z.object({ kind: z.literal('group'), group: z.enum(['infra', 'worker']) }).strict(), z.object({ kind: z.literal('stale') }).strict()]),
    onlyIdle: z.boolean().optional()
  })
  .strict()
const projectConfig = z
  .object({
    slug: z.string(),
    modelProfile: z.string().max(100).optional(),
    name: z.string().trim().min(1, '项目名称不能为空').max(200),
    repoPath: absPath,
    mainBranch: z.string().min(1).max(200),
    releaseBranch: z.string().trim().max(200).optional(),
    icon: projectIconSchema.optional(),
    themeColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    goal: z.string().max(MAX_TEXT),
    worktreeRoot: absPath,
    worktreeSetup: worktreeSetup.optional(),
    mergeChecks: mergeChecksSchema.optional(),
    extraPrompts: z.record(z.string(), z.string().max(20_000)).optional(),
    autoHibernate: autoHibernateSchema.optional(),
    sessions: z.array(sessionConfig).min(1)
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const roles = cfg.sessions.map((s) => s.role)
    if (new Set(roles).size !== roles.length) ctx.addIssue({ code: 'custom', message: '角色名不能重复' })
    if (!roles.includes('triage')) ctx.addIssue({ code: 'custom', message: '必须包含 triage 角色' })
  })
const modelProvider = z.string().refine((p) => isKnownProfile(p), '未知的 Model Provider')
const tier = z.enum(['H', 'M', 'L'])
const profileSlot = z.enum(MODEL_SLOTS)
const workerName = z.string().max(100)
const contextLimit = z.number().int().positive().max(10_000_000)
const workerInput = z.object({ model, modelProvider, name: workerName.optional(), tier: tier.optional(), contextLimit: contextLimit.optional(), profileSlot: profileSlot.optional() }).strict()
const sessionPatch = z
  .object({ model: model.optional(), modelProvider: modelProvider.optional(), tier: tier.nullable().optional(), contextLimit: contextLimit.nullable().optional(), profileSlot: profileSlot.nullable().optional(), displayName: z.string().max(100).optional() })
  .strict()
  .refine((p) => p.model !== undefined || p.modelProvider !== undefined || p.tier !== undefined || p.contextLimit !== undefined || p.profileSlot !== undefined || p.displayName !== undefined, '至少修改一项')
const disableInput = z.object({ disabled: z.boolean(), until: z.string().max(40).optional(), reason: z.string().max(500).optional() }).strict()
const setupAssistantId = z.string().regex(/^setup-[a-z0-9]{1,12}-\d{1,9}$/, '建项目助手编号不合法')
// 作为 git branch 的基线参数：禁止以 - 开头
const createProjectOpts = z
  .object({ createMainBranchFrom: z.string().regex(/^[A-Za-z0-9][\w./-]{0,199}$/, '基线分支名不合法').optional(), setupAssistantId: setupAssistantId.optional(), remote: remoteName.optional(), lastFetch: z.array(subRepoPath).max(MAX_SUB_REPOS + 1).optional(), subRepos: subReposSchema.optional(), checkSwitches: z.array(z.enum(CHECK_ITEM_IDS)).optional() })
  .strict()
  .optional()
const name = z.string().min(1).max(200)
const branchName = z.string().min(1).max(200).refine((b) => !b.startsWith('-'), '分支名不能以 - 开头')
const preflightRequest = z
  .object({
    repoPath: absPath,
    mainBranch: branchName,
    releaseBranch: z.string().trim().max(200).optional(),
    worktreeRoot: absPath,
    name: z.string().max(200).optional(),
    // 模型 Profile 名最长 100（shared/modelProfiles 的 PROFILE_NAME_MAX）
    modelProfile: z.string().trim().max(100).optional()
  })
  .strict()
const applyFixesRequest = preflightRequest.extend({ fixes: z.array(z.enum(['initRepo', 'initialCommit', 'createMainBranch', 'createReleaseBranch', 'gitignore', 'claudeMd'])).max(6), base: branchName.optional(), remote: remoteName.optional(), lastFetch: z.boolean().optional() }).strict()
const subRepoAddRequest = z.object({ repoPath: absPath, worktreeRoot: z.string().max(4000).optional(), input: z.string().max(4000), listed: z.array(subRepoPath).max(MAX_SUB_REPOS) }).strict()
const repoBranchRequest = z.object({ repoPath: absPath, path: subRepoPath, branch: branchName, remote: remoteName.optional(), lastFetch: z.boolean().optional() }).strict()
const text = z.string().min(1).max(MAX_TEXT)
const slugParam = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, 'slug 不合法')
const ptyData = z.string().max(MAX_TEXT)
const dim = z.number().int().min(1).max(1000)
const trustTerminalId = z.string().regex(/^trust-\d{1,9}$/, '临时终端编号不合法')
const draftText = z.string().max(MAX_TEXT)
const draftOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('settings'), patch: z
    .object({
      name: z.string().max(200).optional(),
      mainBranch: z.string().max(200).optional(),
      goal: draftText.optional(),
      slug: z.string().max(40).optional(),
      repoPath: z.string().max(2000).optional(),
      releaseBranch: z.string().max(200).optional(),
      icon: projectIconSchema.nullable().optional(),
      worktreeRoot: z.string().max(2000).optional(),
      worktreeSetup: z.string().max(1000).optional(),
      mergeChecks: mergeChecksSchema.nullable().optional(),
      checkSwitches: z.array(z.enum(CHECK_ITEM_IDS)).optional(),
      modelProfile: z.string().max(100).optional(),
      // 来自仓库项目设置文件的可移植设置（TK-23）：结构与限制和设置文件同一套，交给共享的解析器校验
      themeColor: z.string().max(20).optional(),
      artifactDir: z.string().max(500).optional(),
      extraPrompts: portableField('extraPrompts').nullable().optional(),
      autoHibernate: portableField('autoHibernate').nullable().optional(),
      sessions: portableField('sessions').nullable().optional(),
      // 各档 worker 数量（TK-619）：范围由共享的 applyDraftOp 校验
      workers: z.object({ H: z.number(), M: z.number(), L: z.number() }).strict().optional()
    })
    .strict() }).strict(),
  z.object({ op: z.literal('requirement'), text: draftText }).strict(),
  z.object({ op: z.literal('discussion'), key: z.string().max(20).optional(), title: z.string().max(500), body: draftText }).strict(),
  z.object({ op: z.literal('task'), key: z.string().max(20).optional(), title: z.string().max(500), body: draftText, priority: z.enum(['P0', 'P1', 'P2']).optional(), level: z.number().int().optional() }).strict(),
  z.object({ op: z.literal('remove'), key: z.string().max(20) }).strict()
])
const discussionId = z.string().regex(/^D-\d+$/, '讨论编号不合法')
const reviewDraftId = z.string().regex(/^[\w-]{1,64}$/, '草稿编号不合法')
const reviewText = z.string().max(20_000)
const reviewDraft = z
  .object({
    id: reviewDraftId,
    body: reviewText,
    threadId: z.string().regex(/^C-\d+$/).optional(),
    anchor: z.object({ version: z.number().int().min(1), path: z.string().min(1).max(4096), side: z.enum(['old', 'new']), start: z.number().int().min(1), end: z.number().int().min(1) }).strict().optional()
  })
  .strict()
const discussionStatus = z.enum(['needs-user', 'answered', 'discussing', 'settled', 'closed'])
const sessionAction = z.enum(['start', 'stop', 'restart', 'restart-fresh', 'wake'])
const seqArg = z.number().int().min(0)
const objectRef = z.string().regex(/^(D|TK|S|M|P)-\d+$/)
const timelineCursor = z.object({ ts: z.string().max(40), seq: seqArg }).strict()
const words = z.array(z.string().max(200)).max(200)
const timelineCriteria = z.object({ actors: words.optional(), kinds: words.optional(), exceptKinds: words.optional(), object: objectRef.optional(), routine: z.boolean().optional() }).strict()
const timelineQuery = z.object({ of: objectRef.optional(), eventsOf: z.array(objectRef).max(500).optional(), where: timelineCriteria.optional() }).strict()
const timelineLimit = z.number().int().min(1).max(1000)
const timelinePageRequest = timelineQuery.extend({ before: timelineCursor.optional(), limit: timelineLimit, until: z.object({ seq: seqArg, grouped: z.boolean() }).strict().optional() }).strict()

/** 助手创建时不让界面传助手编号 */
function setupCreateOpts(o: z.infer<typeof createProjectOpts>): Omit<NonNullable<typeof o>, 'setupAssistantId'> {
  const rest = { ...o }
  delete rest.setupAssistantId
  return rest
}

function parse<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const r = schema.safeParse(value)
  if (!r.success) throw new Error(`参数 ${label} 不合法：${r.error.issues.map((i) => i.message).join('；')}`)
  return r.data
}

function slugArg(value: unknown): string {
  const slug = parse(z.string(), value, 'slug')
  validateSlug(slug)
  return slug
}

/**
 * 注册全部 renderer → main 请求处理；入参先校验再交给 AppController。
 * 只接受来自应用自身页面（isAppUrl）的请求，外部页面即使拿到 preload 也无法调用。
 */
export function registerIpc(c: AppController, isAppUrl: (url: string) => boolean): void {
  const handle = (channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, (e, ...args: unknown[]) => {
      const url = e.senderFrame?.url ?? ''
      if (!isAppUrl(url)) throw new Error(`拒绝来自非应用页面的请求：${url || '（未知来源）'}`)
      return fn(e, ...args)
    })
  }
  handle(IPC.listProjects, () => c.listProjects())
  handle(IPC.copyImage, async (_e, png: unknown) => {
    const data = parse(z.instanceof(Uint8Array).refine(isCopyablePng, '只能复制限定大小内的 PNG 图片'), png, 'png')
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(data)], { type: 'image/png' }) })])
  })
  handle(IPC.createProject, (e, cfg: unknown, opts: unknown) => {
    const parsed: ProjectConfig = parse(projectConfig, cfg, 'cfg')
    validateSlug(parsed.slug)
    return c.createProject(e.sender.id, parsed, parse(createProjectOpts, opts ?? undefined, 'opts'))
  })
  handle(IPC.projectPreflight, (_e, req: unknown) => c.projectPreflight(parse(preflightRequest, req, 'req')))
  handle(IPC.trustTerminalStart, (e, p: unknown, cols: unknown, rows: unknown) =>
    c.trustTerminals.start(e.sender.id, parse(absPath, p, 'repoPath'), parse(dim, cols, 'cols'), parse(dim, rows, 'rows'))
  )
  handle(IPC.trustTerminalWrite, (e, id: unknown, d: unknown) => c.trustTerminals.write(e.sender.id, parse(trustTerminalId, id, 'id'), parse(ptyData, d, 'data')))
  handle(IPC.trustTerminalResize, (e, id: unknown, cols: unknown, rows: unknown) =>
    c.trustTerminals.resize(e.sender.id, parse(trustTerminalId, id, 'id'), parse(dim, cols, 'cols'), parse(dim, rows, 'rows'))
  )
  handle(IPC.trustTerminalStop, (e, id: unknown) => c.trustTerminals.stop(e.sender.id, parse(trustTerminalId, id, 'id')))
  handle(IPC.setupAssistantStart, (e, p: unknown) => c.setupAssistants.start(e.sender.id, parse(absPath, p, 'repoPath')))
  handle(IPC.setupAssistantSend, (e, id: unknown, text: unknown) => c.setupAssistants.send(e.sender.id, parse(setupAssistantId, id, 'id'), parse(ptyData, text, 'text')))
  handle(IPC.setupAssistantCreate, (e, id: unknown, opts: unknown) => {
    const o = parse(createProjectOpts, opts ?? undefined, 'opts')
    return c.setupAssistants.create(e.sender.id, parse(setupAssistantId, id, 'id'), setupCreateOpts(o))
  })
  handle(IPC.setupAssistantApply, (e, id: unknown, op: unknown) => c.setupAssistants.apply(e.sender.id, parse(setupAssistantId, id, 'id'), parse(draftOp, op, 'op')))
  handle(IPC.setupAssistantCheckTrust, (e, id: unknown) => c.setupAssistants.checkTrust(e.sender.id, parse(setupAssistantId, id, 'id')))
  handle(IPC.setupAssistantStop, (e, id: unknown) => c.setupAssistants.stop(e.sender.id, parse(setupAssistantId, id, 'id')))
  handle(IPC.projectApplyFixes, (_e, req: unknown) => c.projectApplyFixes(parse(applyFixesRequest, req, 'req')))
  handle(IPC.readRepoProjectSettings, (_e, p: unknown, b: unknown) => c.readRepoProjectSettings(parse(absPath, p, 'repoPath'), parse(branchName, b, 'mainBranch')))
  handle(IPC.switchProject, (e, slug: unknown) => c.switchProject(e.sender.id, slugArg(slug)))
  handle(IPC.openProject, (e, slug: unknown) => c.openProject(e.sender.id, slugArg(slug)))
  handle(IPC.getOverview, () => c.getOverview())
  handle(IPC.overviewJump, (_e, slug: unknown, ref: unknown) => c.overviewJump(slugArg(slug), parse(z.string().min(1).max(300), ref, 'ref')))
  handle(IPC.openOverviewWindow, () => c.openOverviewWindow())
  handle(IPC.runMenuCommand, (_e, id: unknown) => c.deps.host.runMenuCommand?.(parse(z.enum(MENU_COMMAND_IDS), id, 'id')))
  handle(IPC.coordinatorView, () => c.coordinator.view())
  handle(IPC.coordinatorSend, (_e, id: unknown, text: unknown) => c.coordinator.send(parse(z.string().uuid(), id, 'id'), parse(z.string().min(1).max(100_000), text, 'text')))
  handle(IPC.coordinatorRetry, (_e, id: unknown) => c.coordinator.retry(parse(z.string().uuid(), id, 'id')))
  handle(IPC.coordinatorStop, () => c.coordinator.stop())
  handle(IPC.coordinatorMarkRead, () => c.coordinator.markRead())
  handle(IPC.coordinatorOpenRef, (_e, slug: unknown, ref: unknown) => c.coordinator.openRef(slugArg(slug), parse(z.string().regex(/^(TK|D|P|S)-\d+$/), ref, 'ref')))
  handle(IPC.coordinatorMemory, () => c.coordinator.getMemory())
  handle(IPC.coordinatorSaveMemory, (_e, content: unknown, version: unknown) => c.coordinator.saveMemory(parse(z.string().max(100_000), content, 'content'), parse(z.string().min(1).max(64), version, 'version')))
  handle(IPC.windowCloseReply, (e, handled: unknown) => c.deps.host.closeReply?.(e.sender.id, parse(z.boolean(), handled, 'handled')))
  handle(IPC.openNewProjectWindow, () => c.openNewProjectWindow())
  handle(IPC.archivePreview, (_e, slug: unknown) => c.archivePreview(slugArg(slug)))
  handle(IPC.archiveInfo, (_e, slug: unknown) => c.archiveInfo(slugArg(slug)))
  const discardArg = z.array(z.string().max(64)).max(1000).optional()
  handle(IPC.archiveProject, (e, slug: unknown, discard: unknown) => {
    const ids = parse(discardArg, discard, 'discard')
    return c.archiveProject(e.sender.id, slugArg(slug), ids ? { discard: ids } : {})
  })
  handle(IPC.deletePreview, (_e, slug: unknown) => c.deletePreview(slugArg(slug)))
  handle(IPC.unarchiveProject, (_e, slug: unknown) => c.unarchiveProject(slugArg(slug)))
  handle(IPC.restoreAndOpenProject, (e, slug: unknown, openAs: unknown) => c.restoreAndOpen(e.sender.id, slugArg(slug), parse(z.enum(['reopen', 'switch']), openAs, 'openAs')))
  const archiveRequestId = z.string().regex(/^AR-\d+$/)
  handle(IPC.archiveRequestStart, (e, slug: unknown) => c.archiveRequests.start(e.sender.id, slugArg(slug)))
  handle(IPC.archiveRequestCancel, (_e, id: unknown) => c.archiveRequests.cancel(parse(archiveRequestId, id, 'id')))
  handle(IPC.archivePlanView, (_e, id: unknown) => c.archiveRequests.planView(parse(archiveRequestId, id, 'id')))
  handle(IPC.archiveRequestConfirm, (e, id: unknown, discard: unknown) => c.archiveRequests.confirm(e.sender.id, parse(archiveRequestId, id, 'id'), parse(discardArg, discard, 'discard')))
  handle(IPC.listArchiveRequests, () => c.archiveRequests.listActive())
  handle(IPC.takeArchiveConfirm, () => c.takeOverviewArchiveConfirm())
  handle(IPC.setProjectArchived, (e, slug: unknown, archived: unknown) => c.setProjectArchived(e.sender.id, slugArg(slug), parse(z.boolean(), archived, 'archived')))
  handle(IPC.deleteProject, (e, slug: unknown, confirmName: unknown, opts: unknown) =>
    c.deleteProject(e.sender.id, slugArg(slug), parse(z.string().max(200), confirmName, 'confirmName'), parse(z.object({ worktrees: z.boolean(), branches: z.boolean(), discard: discardArg }).strict(), opts, 'opts'))
  )
  handle(IPC.getSessions, (e) => c.getSessions(e.sender.id))
  handle(IPC.sessionAction, (e, r: unknown, a: unknown) =>
    c.sessionAction(e.sender.id, parse(role, r, 'role'), parse(sessionAction, a, 'action'))
  )
  handle(IPC.quotaResume, (e, r: unknown) => c.quotaResume(e.sender.id, parse(role, r, 'role')))
  handle(IPC.ptySnapshot, (e, n: unknown) => c.ptySnapshot(e.sender.id, parse(name, n, 'name')))
  handle(IPC.setIntervention, (e, n: unknown) => c.setIntervention(e.sender.id, parse(name.nullable(), n, 'name')))
  handle(IPC.ptyWrite, (e, n: unknown, d: unknown) => c.ptyWrite(e.sender.id, parse(name, n, 'name'), parse(ptyData, d, 'data')))
  handle(IPC.ptyResize, (e, n: unknown, cols: unknown, rows: unknown) =>
    c.ptyResize(e.sender.id, parse(name, n, 'name'), parse(dim, cols, 'cols'), parse(dim, rows, 'rows'))
  )
  handle(IPC.panelEvents, (e) => c.timeline.panelEvents(e.sender.id))
  handle(IPC.timelinePage, (e, r: unknown) => c.timeline.page(e.sender.id, parse(timelinePageRequest, r, 'req')))
  handle(IPC.timelineGroup, (e, w: unknown, o: unknown, b: unknown, l: unknown) => c.timeline.group(e.sender.id, parse(timelineCriteria, w, 'where'), parse(objectRef, o, 'object'), parse(timelineCursor, b, 'before'), parse(timelineLimit, l, 'limit')))
  handle(IPC.timelineUpdate, (e, q: unknown, a: unknown, ch: unknown) => c.timeline.update(e.sender.id, parse(timelineQuery, q, 'q'), parse(seqArg, a, 'after'), parse(z.array(seqArg).max(2000), ch, 'changed')))
  handle(IPC.timelineSearch, (e, w: unknown, q: unknown) => c.timeline.search(e.sender.id, parse(timelineCriteria, w, 'where'), parse(z.string().max(1000), q, 'query')))
  handle(IPC.timelineUnread, (e, a: unknown) => c.timeline.unread(e.sender.id, parse(seqArg, a, 'after')))
  handle(IPC.timelineActors, (e) => c.timeline.actors(e.sender.id))
  handle(IPC.listDiscussions, (e) => c.listDiscussions(e.sender.id))
  handle(IPC.discussionTopicInfo, (e, id: unknown, version: unknown) => c.discussionTopicInfo(e.sender.id, parse(discussionId, id, 'id'), parse(z.number().int().min(1).optional(), version, 'version')))
  handle(IPC.discussionTopicHtml, (e, id: unknown, version: unknown) => c.discussionTopicHtml(e.sender.id, parse(discussionId, id, 'id'), parse(z.number().int().min(1).optional(), version, 'version')))
  handle(IPC.discussionQuestionHistory, (e, id: unknown) => c.discussionQuestionHistory(e.sender.id, parse(discussionId, id, 'id')))
  handle(IPC.listTasks, (e) => c.listTasks(e.sender.id))
  handle(IPC.replyDiscussion, (e, id: unknown, body: unknown, status: unknown) =>
    c.replyDiscussion(
      e.sender.id,
      parse(discussionId, id, 'id'),
      parse(text, body, 'body'),
      parse(discussionStatus.optional(), status ?? undefined, 'status')
    )
  )
  handle(IPC.reviewView, (e, id: unknown, version: unknown, mode: unknown) =>
    c.reviewView(e.sender.id, parse(discussionId, id, 'id'), parse(z.number().int().min(1).optional(), version, 'version'), parse(z.enum(['base', 'prev']).optional(), mode, 'mode'))
  )
  handle(IPC.reviewSaveDraft, (e, id: unknown, draft: unknown) => c.reviewSaveDraft(e.sender.id, parse(discussionId, id, 'id'), parse(reviewDraft, draft, 'draft')))
  handle(IPC.reviewDeleteDraft, (e, id: unknown, draftId: unknown) => c.reviewDeleteDraft(e.sender.id, parse(discussionId, id, 'id'), parse(reviewDraftId, draftId, 'draftId')))
  handle(IPC.reviewSaveOverall, (e, id: unknown, t: unknown) => c.reviewSaveOverall(e.sender.id, parse(discussionId, id, 'id'), parse(reviewText, t, 'text')))
  handle(IPC.reviewSubmit, (e, id: unknown, t: unknown) => c.reviewSubmit(e.sender.id, parse(discussionId, id, 'id'), parse(reviewText, t, 'overall')))
  handle(IPC.reviewAction, (e, id: unknown, action: unknown, version: unknown) =>
    c.reviewAction(e.sender.id, parse(discussionId, id, 'id'), parse(z.enum(['merge', 'convert', 'abandon', 'undo']), action, 'action'), parse(z.number().int().min(1), version, 'version'))
  )
  handle(IPC.discussionReads, (e) => c.discussionReads(e.sender.id))
  handle(IPC.discussionMarkRead, (e, id: unknown) => c.discussionMarkRead(e.sender.id, parse(discussionId, id, 'id')))
  handle(IPC.discussionMarkUnread, (e, id: unknown) => c.discussionMarkUnread(e.sender.id, parse(discussionId, id, 'id')))
  handle(IPC.setDiscussionPinned, (e, id: unknown, pinned: unknown) => c.setDiscussionPinned(e.sender.id, parse(discussionId, id, 'id'), parse(z.boolean(), pinned, 'pinned')))
  handle(IPC.setDiscussionStatus, (e, id: unknown, status: unknown, reason: unknown) =>
    c.setDiscussionStatus(e.sender.id, parse(discussionId, id, 'id'), parse(discussionStatus, status, 'status'), parse(z.string().max(2000).optional(), reason, 'reason'))
  )
  handle(IPC.addWorker, (e, input: unknown) => c.addWorker(e.sender.id, parse(workerInput, input, 'input')))
  handle(IPC.updateSession, (e, r: unknown, patch: unknown) =>
    c.updateSession(e.sender.id, parse(role, r, 'role'), parse(sessionPatch, patch, 'patch'))
  )
  handle(IPC.setWorkerDisabled, (e, r: unknown, input: unknown) => c.setWorkerDisabled(e.sender.id, parse(role, r, 'role'), parse(disableInput, input, 'input')))
  handle(IPC.listStartedProjects, () => c.listStartedProjects())
  handle(IPC.listBackgroundProjects, () => c.backgroundProjects())
  handle(IPC.stopProjectAndClose, (e, slug: unknown) => c.stopProjectAndClose(e.sender.id, slugArg(slug)))
  handle(IPC.reopenProject, (_e, slug: unknown) => c.reopenProject(slugArg(slug)))
  handle(IPC.getSettings, () => c.getSettings())
  handle(IPC.getRestartGate, () => c.getRestartGate())
  handle(IPC.getAppLocation, () => c.getAppLocation())
  handle(IPC.getSigningStatus, () => c.getSigningStatus())
  handle(IPC.dismissSigningNotice, () => c.dismissSigningNotice())
  handle(IPC.getSleepGuard, () => c.getSleepGuard())
  handle(IPC.costSummary, (_e, q: unknown) => c.costSummary(parse(costSummaryQuery, q, 'query')))
  handle(IPC.costByTask, (_e, q: unknown) => c.costByTask(parse(costByTaskQuery, q, 'query')))
  handle(IPC.costTimeline, (_e, q: unknown) => c.costTimeline(parse(costTimelineQuery, q, 'query')))
  handle(IPC.openCostWindow, () => c.openCostWindow())
  handle(IPC.getRunStats, (_e, q: unknown) => c.getRunStats(parse(runStatsQuery, q, 'query')))
  handle(IPC.openRunStatMessage, (_e, p: unknown, r: unknown) => c.openRunStatMessage(parse(costSlug, p, 'project'), parse(z.string().regex(/^((TK|D)-|#)\d+$/), r, 'ref')))
  handle(IPC.projectIconData, (_e, slug: unknown) => c.projectIconData(parse(costSlug, slug, 'slug')))
  handle(IPC.crossProjectThreads, (_e, slug: unknown) => c.crossProjectThreads(slugArg(slug)))
  // 图标文件（TK-99）：已有项目（slug 对得上）在它的主工作目录里找，项目还不存在时按界面给的仓库目录（本机看板 TK-48）
  const iconSlug = z.string().max(64)
  handle(IPC.previewIconFile, (_e, slug: unknown, repo: unknown, p: unknown) => c.previewIconFile(parse(iconSlug, slug, 'slug'), parse(absPath, repo, 'repoPath'), parse(z.string().max(500), p, 'path')))
  handle(IPC.listIconCandidates, (_e, slug: unknown, repo: unknown) => c.listIconCandidates(parse(iconSlug, slug, 'slug'), parse(absPath, repo, 'repoPath')))
  handle(IPC.pickIconFile, async (e, slug: unknown, repo: unknown) => {
    const s = parse(iconSlug, slug, 'slug')
    const repoPath = parse(absPath, repo, 'repoPath')
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts: Electron.OpenDialogOptions = { defaultPath: await c.iconRootDir(s, repoPath), properties: ['openFile'], filters: [{ name: '图片', extensions: ICON_FILE_EXTS as string[] }] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled || !r.filePaths[0] ? undefined : c.relativizeIconFile(s, repoPath, r.filePaths[0])
  })
  handle(IPC.openTaskInProject, (_e, p: unknown, t: unknown) => c.openTaskInProject(parse(costSlug, p, 'project'), parse(z.string().regex(/^TK-\d+$/), t, 'taskId')))
  handle(IPC.costRealtime, (_e, q: unknown) => c.costRealtime(parse(costRealtimeQuery, q, 'query')))
  handle(IPC.costSubscribe, async (e, active: unknown) => c.costSubscribe(e.sender.id, parse(z.boolean(), active, 'active')))
  handle(IPC.costRebuild, (_e, p: unknown) => c.costRebuild(parse(costSlug.optional(), p, 'project')))
  handle(IPC.switchToInstalled, () => c.switchToInstalled())
  handle(IPC.updateSettings, (_e, p: unknown) => c.updateSettings(parse(settingsPatch, p, 'patch')))
  handle(IPC.rerunWorktreeSetup, (e, r: unknown) => c.rerunWorktreeSetup(e.sender.id, parse(role, r, 'role')))
  handle(IPC.integrationSetupView, (e) => c.integrationSetup.view(e.sender.id))
  handle(IPC.rerunIntegrationSetup, (e) => c.integrationSetup.rerun(e.sender.id))
  handle(IPC.revealIntegrationSetupLog, (e) => c.integrationSetup.revealLog(e.sender.id))
  handle(IPC.updateProjectSettings, (e, p: unknown) => c.updateProjectSettings(e.sender.id, parse(projectSettingsPatch, p, 'patch')))
  handle(IPC.compareRepoProjectSettings, (e) => c.compareRepoProjectSettings(e.sender.id))
  handle(IPC.saveRepoProjectSettings, (e) => c.saveRepoProjectSettings(e.sender.id))
  handle(IPC.applyRepoProjectSettings, (e) => c.applyRepoProjectSettings(e.sender.id))
  handle(IPC.acknowledgeIssue, (e, k: unknown) => c.acknowledgeIssue(e.sender.id, parse(z.string().min(1).max(200), k, 'issueKey')))
  handle(IPC.removeWorker, (e, r: unknown) => c.removeWorker(e.sender.id, parse(role, r, 'role')))
  handle(IPC.restartAllSessions, (e) => c.restartAllSessions(e.sender.id))
  handle(IPC.getSystemLoad, () => c.getSystemLoad())
  handle(IPC.getExecStats, (_e, reset) => c.getExecStats(reset === true))
  handle(IPC.integrationDirtyView, (e) => c.integrationDirty.view(e.sender.id))
  handle(IPC.integrationQuarantine, (e) => c.integrationDirty.quarantine(e.sender.id))
  handle(IPC.integrationRestore, (e, id: unknown) => c.integrationDirty.restore(e.sender.id, parse(z.string().regex(/^[0-9]{8}-[0-9]{6}(-[0-9]+)?$/), id, 'batchId')))
  handle(IPC.welcomeShouldShow, () => c.welcomeShouldShow())
  handle(IPC.welcomeDismiss, () => c.welcomeDismiss())
  handle(IPC.killCommand, (e, r: unknown, p: unknown) => c.killCommand(e.sender.id, parse(role, r, 'role'), parse(z.number().int().min(2), p, 'pid')))
  handle(IPC.getLoginState, (e) => c.getLoginState(e.sender.id))
  handle(IPC.loginAction, (e, a: unknown) => c.loginAction(e.sender.id, parse(loginActionSchema, a, 'action')))
  handle(IPC.strayAction, (e, r: unknown, a: unknown) => c.strayAction(e.sender.id, parse(role, r, 'role'), parse(z.enum(['stop', 'adopt', 'ignore']), a, 'action')))
  handle(IPC.restartSessions, (e, o: unknown) => c.restartSessionsOfWindow(e.sender.id, parse(restartOpts, o, 'opts')))
  handle(IPC.listModelProviders, () => c.listModelProviders())
  handle(IPC.migrateProfileRefsToDefault, (_e, name: unknown) => c.migrateProfileRefsToDefault(z.string().min(1).max(100).parse(name)))
  const profileNameSchema = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/)
  handle(IPC.setEnvSecret, (_e, key: unknown, value: unknown) => c.setEnvSecret(parse(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/), key, 'key'), parse(z.string().min(1).max(2000), value, 'value')))
  handle(IPC.listCoserProfiles, () => c.listCoserProfiles())
  handle(IPC.importCoserProfile, (_e, file: unknown, opts: unknown) =>
    c.importCoserProfile(
      parse(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/), file, 'file'),
      parse(z.object({ name: z.string().max(60).optional(), overwriteSecrets: z.boolean().optional() }).optional(), opts, 'opts') ?? {}
    )
  )
  handle(IPC.testProfileConnection, (_e, name: unknown) => c.testProfileConnection(parse(profileNameSchema, name, 'name')))
  // 主入口 `/` 的 skill 列表（TK-337）：只读扫描，缓存约 30 秒
  // 缓存按项目（slug）：每次重新扫描都重新解析主工作目录的位置（本机看板 TK-48）
  const skillCache = new SkillCache(async (slug) => {
    const p = await c.store.get(slug)
    if (!p) return []
    // 项目级 skill 是主工作分支上的文件：在主工作目录（检出主工作分支的目录）里扫，不读仓库目录的工作区；
    // 主工作目录还没创建时只有用户级与插件的
    const loc = await integrationLocationOf(p, (cwd, args) => defaultGit(cwd, [...args]))
    return scanSkills({ repoPath: p.repoPath, projectDir: loc.exists ? loc.dir : null, disabledPlugins: disabledSessionPlugins(c.deps.settings.disabledSessionPlugins), log: (m) => console.warn(m) })
  })
  handle(IPC.listSkills, async (_e, slug: unknown) => skillCache.list(slugArg(slug)))
  // 创建对话留档（TK-520）：项目数据目录里的 setup-chat.json，没有返回 null
  handle(IPC.readSetupChat, (_e, slug: unknown) => readSetupChat(c.deps.paths.projectDir(parse(slugParam, slug, 'slug'))))
  // 智能 Profile 的网络确认（TK-333）
  handle(IPC.networkState, () => c.smartNetwork.view())
  handle(IPC.openLocalNetworkSettings, () => c.smartNetwork.openLocalNetworkSettings())
  handle(IPC.networkConfirm, (_e, smart: unknown, staticProfile: unknown) => c.smartNetwork.gate.confirm(parse(z.string().min(1).max(100), smart, 'smart'), parse(z.string().min(1).max(100), staticProfile, 'staticProfile')))
  handle(IPC.networkCancel, () => c.smartNetwork.gate.cancel())
  handle(IPC.networkHint, (_e, reason: unknown) => c.smartNetwork.trigger(parse(z.string().max(40), reason, 'reason')))
  handle(IPC.listOpenProjects, (e) => c.listOpenProjects(e.sender.id))
  handle(IPC.detachFollowUp, (e, n: unknown) => c.detachFollowUp(e.sender.id, parse(z.number().int().positive(), n, 'inputSeq')))
  handle(IPC.moveUserInput, (e, n: unknown, s: unknown) => c.moveUserInput(e.sender.id, parse(z.number().int().positive(), n, 'inputSeq'), parse(slugParam, s, 'targetSlug')))
  handle(IPC.getUpdateStatus, (e) => c.getUpdateStatus(e.sender.id))
  handle(IPC.installUpdate, (e) => c.installUpdate(e.sender.id))
  handle(IPC.getReleaseStatus, (e) => c.getReleaseStatus(e.sender.id))
  handle(IPC.listUnreleased, (e) => c.listUnreleased(e.sender.id))
  handle(IPC.startRelease, (e, level: unknown) => c.startRelease(e.sender.id, parse(z.enum(['patch', 'minor', 'major']), level, 'level')))
  handle(IPC.dismissRelease, (e) => c.dismissRelease(e.sender.id))
  handle(IPC.getPendingDetail, (e) => c.getPendingDetail(e.sender.id))
  handle(IPC.relaunchApp, () => c.relaunchApp())
  handle(IPC.cancelAutoRestart, () => c.cancelAutoRestart())
  handle(IPC.dismissUpdateNotice, () => c.dismissUpdateNotice())
  handle(IPC.reportRestartBlocked, (e, b: unknown) => c.reportRestartBlocked(e.sender.id, parse(z.boolean(), b, 'blocked')))
  handle(IPC.getMemory, (e, r: unknown) => c.getMemory(e.sender.id, parse(role, r, 'role')))
  handle(IPC.readClaudeMemory, (e, r: unknown) => c.readClaudeMemory(e.sender.id, parse(role, r, 'role')))
  handle(IPC.openClaudeMemoryDir, (e, r: unknown) => c.openClaudeMemoryDir(e.sender.id, parse(role, r, 'role')))
  handle(IPC.saveMemory, (e, r: unknown, content: unknown, version: unknown) =>
    c.saveMemory(e.sender.id, parse(role, r, 'role'), parse(z.string().max(100_000), content, 'content'), parse(z.string().min(1).max(64), version, 'version'))
  )
  handle(IPC.resendInput, (e, n: unknown) => c.resendInput(e.sender.id, parse(z.number().int().positive(), n, 'inputSeq')))
  // agent 操控（TK-356）
  const agentDecision = z.object({ approve: z.boolean(), note: z.string().max(2000).optional(), grant: z.boolean().optional() })
  // 外部程序的消息（D-117）
  const externalSource = z.string().refine(validSource)
  handle(IPC.externalSnapshot, () => c.external.service.snapshot())
  handle(IPC.externalDecide, (_e, s: unknown, allow: unknown) => c.external.service.decide(parse(externalSource, s, 'source'), parse(z.boolean(), allow, 'allow')))
  handle(IPC.externalSetSource, (_e, s: unknown, d: unknown) => c.external.service.setSource(parse(externalSource, s, 'source'), parse(z.enum(['allowed', 'denied']), d, 'decision')))
  handle(IPC.externalRemoveSource, (_e, s: unknown) => c.external.service.removeSource(parse(externalSource, s, 'source')))
  handle(IPC.cliState, () => c.external.cliState())
  handle(IPC.cliInstall, () => c.external.cliInstall())
  handle(IPC.cliUninstall, () => c.external.cliUninstall())
  // 资源与独占锁（TK-492）
  const resourceId = z.literal('local:compute')
  const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
  handle(IPC.researchView, (e) => c.researchView(e.sender.id))
  handle(IPC.researchCancel, (e, id: unknown) => c.researchCancel(e.sender.id, parse(z.string().regex(/^R-\d+$/), id, 'id')))
  handle(IPC.branchPushView, (e) => c.branchPushView(e.sender.id))
  handle(IPC.checkSetupView, (e) => c.checkSetupView(e.sender.id))
  handle(IPC.checkSetupSwitch, (e, key, on, opts) => c.checkSetupSwitch(e.sender.id, parse(checkKey, key, 'key'), parse(z.boolean(), on, 'on'), parse(z.object({ appMerge: z.boolean().optional() }).strict().optional(), opts ?? undefined, 'opts')))
  handle(IPC.checkSetupConfigure, (e, key, ask) => c.checkSetupConfigure(e.sender.id, parse(checkKey, key, 'key'), parse(z.string().max(500).optional(), ask ?? undefined, 'ask')))
  handle(IPC.checkSetupAct, (e, key, action) => c.checkSetupAct(e.sender.id, parse(checkKey, key, 'key'), parse(z.enum(['cancel', 'retry', 'open', 'keep']), action, 'action')))
  handle(IPC.branchPushRetry, (e) => c.branchPushRetry(e.sender.id))
  handle(IPC.appMergeView, (e) => c.appMergeView(e.sender.id))
  handle(IPC.appMergeLog, (e) => c.appMergeLog(e.sender.id))
  handle(IPC.fullTestView, (e) => c.fullTestView(e.sender.id))
  handle(IPC.fullTestLog, (e) => c.fullTestLog(e.sender.id))
  handle(IPC.fullTestStart, (e) => c.fullTestStart(e.sender.id))
  handle(IPC.fullTestCancel, (e) => c.fullTestCancel(e.sender.id))
  handle(IPC.verifyLog, (e) => c.verifyLog(e.sender.id))
  handle(IPC.verifyScore, (e) => c.verifyScore(e.sender.id))
  handle(IPC.verifyMemoryRevert, (e, id: unknown) => c.verifyMemoryRevert(e.sender.id, parse(z.number().int().positive(), id, 'changeId')))
  handle(IPC.taskVerify, (e, t: unknown) => c.taskVerify(e.sender.id, parse(z.string().regex(/^TK-\d+$/), t, 'taskId')))
  handle(IPC.appMergeCancel, (e, t: unknown) => c.appMergeCancel(e.sender.id, parse(z.string().regex(/^TK-\d+$/), t, 'taskId')))
  handle(IPC.appMergeRetry, (e, t: unknown) => c.appMergeRetry(e.sender.id, parse(z.string().regex(/^TK-\d+$/), t, 'taskId')))
  handle(IPC.resourceSnapshot, () => c.resources.snapshot())
  handle(IPC.resourcePendingList, () => c.resources.pendingCards())
  handle(IPC.resourceDecide, (_e, batch: unknown, d: unknown) => c.resources.service.decide(parse(z.string().regex(/^XR-\d+$/), batch, 'batch'), parse(z.enum(['approve', 'reject', 'approveFromNextNight']), d, 'decision')))
  handle(IPC.resourceCancel, (_e, id: unknown) => c.resources.service.cancel(parse(z.string().regex(/^XR-\d+$/), id, 'id'), { note: '用户在设置页取消' }))
  handle(IPC.resourceUpdateDef, (_e, r: unknown, patch: unknown) =>
    c.resources.service.updateDef(
      parse(resourceId, r, 'resource'),
      parse(z.object({ availability: z.enum(['always', 'never', 'window']).optional(), exclusiveWindows: z.array(z.object({ start: hm, end: hm }).strict()).min(1).max(8).optional(), preemptGraceMin: z.number().int().min(0).max(240).optional(), expiryWarnMin: z.number().int().min(0).max(240).optional() }).strict(), patch, 'patch')
    )
  )
  handle(IPC.resourcePreviewAlways, () => c.resources.previewAlways())
  handle(IPC.resourceReorder, (_e, r: unknown, ids: unknown) => c.resources.service.reorder(parse(resourceId, r, 'resource'), parse(z.array(z.string().regex(/^XR-\d+$/)).max(200), ids, 'ids')))
  handle(IPC.resourceEndNow, (_e, r: unknown) => c.resources.service.endExclusiveNow(parse(resourceId, r, 'resource')))
  handle(IPC.resourceGrantNow, (_e, key: unknown) => c.resources.grantNow(parse(z.string().regex(/^(XR-\d+|[^:]+:TK-\d+)$/), key, 'key')))
  // 互斥资源（TK-544）：占用检查命令会在本机执行，只能从这里（用户在设置页）写入，MCP 没有对应入口
  const mutexId = z.string().regex(/^MX-\d+$/)
  const mutexDef = z.object({ name: z.string().min(1).max(40), usage: z.string().max(4000).optional(), remindAfterMin: z.number().int().min(1).max(1440).optional(), checkCommand: z.string().max(2000).optional() }).strict()
  handle(IPC.mutexCreate, (_e, input: unknown) => c.resources.mutex.createDef(parse(mutexDef, input, 'input')))
  handle(IPC.mutexUpdate, (_e, id: unknown, patch: unknown) => c.resources.mutex.updateDef(parse(mutexId, id, 'id'), parse(mutexDef.partial(), patch, 'patch')))
  handle(IPC.mutexRemove, (_e, id: unknown) => c.resources.mutex.removeDef(parse(mutexId, id, 'id')))
  handle(IPC.mutexReorder, (_e, id: unknown, keys: unknown) => c.resources.mutex.reorder(parse(mutexId, id, 'id'), parse(z.array(z.string().regex(/^[^:]+:TK-\d+$/)).max(200), keys, 'keys')))
  handle(IPC.mutexForceRelease, (_e, id: unknown) => c.resources.mutex.forceRelease(parse(mutexId, id, 'id')))
  handle(IPC.mutexTestCheck, (_e, command: unknown) => c.resources.mutex.testCheck(parse(z.string().trim().min(1).max(2000), command, 'command')))
  // 条件资源（D-136）：脚本会在本机执行；这里是用户的入口（保存即生效、批准 Architect 提交的脚本）
  const conditionId = z.string().regex(/^CD-\d+$/)
  const conditionScript = z.string().max(8000)
  const conditionDef = z.object({ name: z.string().min(1).max(40), script: conditionScript.optional(), intervalSec: z.number().int().min(10).max(3600).optional(), usage: z.string().max(1000).optional() }).strict()
  handle(IPC.conditionCreate, (_e, input: unknown) => c.resources.condition.create(parse(conditionDef, input, 'input')))
  handle(IPC.conditionUpdate, (_e, id: unknown, patch: unknown) => c.resources.condition.update(parse(conditionId, id, 'id'), parse(conditionDef.partial(), patch, 'patch')))
  handle(IPC.conditionRemove, (_e, id: unknown) => c.resources.condition.remove(parse(conditionId, id, 'id')))
  const conditionSeen = z.object({ script: conditionScript, name: z.string().max(40), intervalSec: z.number().int() }).strict()
  handle(IPC.conditionApprove, (_e, id: unknown, seen: unknown) => c.resources.condition.approve(parse(conditionId, id, 'id'), parse(conditionSeen, seen, 'seen')))
  handle(IPC.conditionReject, (_e, id: unknown, seen: unknown) => c.resources.condition.reject(parse(conditionId, id, 'id'), parse(conditionSeen, seen, 'seen')))
  handle(IPC.conditionTest, (_e, script: unknown) => c.resources.condition.test(parse(conditionScript.min(1), script, 'script')))
  handle(IPC.conditionCheckNow, (_e, id: unknown) => c.resources.condition.checkNow(parse(conditionId, id, 'id')))
  handle(IPC.agentRequestList, (e) => c.agentControlOf(e.sender.id).list())
  handle(IPC.agentRequestDecide, (e, id: unknown, d: unknown) => c.agentControlOf(e.sender.id).decide(parse(z.string().regex(/^C-\d+$/), id, 'id'), parse(agentDecision, d, 'decision')))
  handle(IPC.agentGrantList, (e) => c.agentControlOf(e.sender.id).grants())
  handle(IPC.agentGrantRevoke, (e, s: unknown, t: unknown) => {
    c.agentControlOf(e.sender.id).revokeGrant(parse(z.string().min(1).max(200), s, 'session'), parse(z.string().min(1).max(200), t, 'tool'))
  })
  handle(IPC.sendToRoadmap, (e, p: unknown, t: unknown, a: unknown) =>
    c.sendToRoadmap(e.sender.id, parse(z.string().regex(/^P-\d+$/).optional(), p ?? undefined, 'phase'), parse(text, t, 'text'), parse(attachmentList, a ?? [], 'attachments'))
  )
  // 讨论入库（D-74）
  const repoPath = z.string().min(1).max(1000)
  handle(IPC.sendToFiles, (e, p: unknown, t: unknown, a: unknown) => c.sendToFiles(e.sender.id, parse(z.array(repoPath).min(1).max(20), p, 'paths'), parse(text, t, 'text'), parse(attachmentList, a ?? [], 'attachments')))
  handle(IPC.repoFileSearch, (e, q: unknown) => c.repoFileSearch(e.sender.id, parse(z.string().max(1000), q, 'query')))
  // 文件引用与预览（TK-488）
  handle(IPC.fileRefsCheck, (e, p: unknown) => c.fileRefsCheck(e.sender.id, parse(z.array(repoPath).max(200), p, 'paths')))
  handle(IPC.filePreview, (e, p: unknown) => c.filePreview(e.sender.id, parse(repoPath, p, 'path')))
  handle(IPC.repoTree, (e) => c.repoTree(e.sender.id))
  handle(IPC.repoSubTree, (e, repo) => c.repoSubTree(e.sender.id, String(repo)))
  handle(IPC.fileTreeList, (e, dirs) => c.fileTreeList(e.sender.id, Array.isArray(dirs) ? dirs.map(String) : []))
  handle(IPC.fileTreeStatus, (e) => c.fileTreeStatus(e.sender.id))
  handle(IPC.integrationDirInfo, (e) => c.integrationDirInfo(e.sender.id))
  handle(IPC.fileReveal, (e, p: unknown) => c.fileReveal(e.sender.id, parse(repoPath, p, 'path')))
  handle(IPC.sendToFilePreview, (e, p: unknown, l: unknown, t: unknown, a: unknown) =>
    c.sendToFilePreview(e.sender.id, parse(repoPath, p, 'path'), parse(z.number().int().min(1).optional(), l ?? undefined, 'line'), parse(text, t, 'text'), parse(attachmentList, a ?? [], 'attachments'))
  )
  handle(IPC.discussionBind, (e, id: unknown, p: unknown) => c.discussionBind(e.sender.id, parse(discussionId, id, 'id'), parse(repoPath.nullable(), p, 'path')))
  handle(IPC.discussionDiscardDraft, (e, id: unknown) => c.discussionDiscardDraft(e.sender.id, parse(discussionId, id, 'id')))
  handle(IPC.discussionRepoVersion, (e, id: unknown) => c.discussionRepoVersion(e.sender.id, parse(discussionId, id, 'id')))
  handle(IPC.discussionTextTopic, (e, id: unknown, version: unknown) => c.discussionTextTopic(e.sender.id, parse(discussionId, id, 'id'), parse(z.number().int().min(1).optional(), version, 'version')))
  handle(IPC.sendToObject, (e, k: unknown, id: unknown, t: unknown, a: unknown, m: unknown) =>
    c.sendToObject(e.sender.id, parse(z.enum(['discussion', 'task', 'phase', 'scheduler', 'monitor']), k, 'kind'), parse(z.string().regex(/^(D|TK|P|S|M)-\d+$/), id, 'id'), parse(text, t, 'text'), parse(attachmentList, a ?? [], 'attachments'), parse(z.boolean(), m ?? false, 'viaMention'))
  )
  handle(IPC.sendUserInput, (e, t: unknown, a: unknown, r: unknown) =>
    c.sendUserInput(e.sender.id, parse(text, t, 'text'), parse(attachmentList, a ?? [], 'attachments'), parse(z.number().int().positive().optional(), r ?? undefined, 'replyToSeq'))
  )
  handle(IPC.saveAttachment, (e, d: unknown, m: unknown) => c.saveAttachment(e.sender.id, parse(binary, d, 'data'), parse(z.string().max(100), m, 'mime')))
  handle(IPC.userTyping, async (e) => void (await c.preWakeOnTyping(e.sender.id)))
  handle(IPC.readAttachment, (e, p: unknown) => c.readAttachment(e.sender.id, parse(z.string().min(1).max(2000), p, 'path')))
  handle(IPC.resolvePathInput, (_e, input: unknown) => resolvePathInput(parse(z.string().max(2000), input, 'input'), { env: c.baseEnv, home: homedir(), exists: existsSync }))
  handle(IPC.pickDirectory, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? undefined : r.filePaths[0]
  })
  handle(IPC.defaultSessions, () => defaultSessions())
  handle(IPC.defaultWorktreeRoot, (_e, slug: unknown) => c.defaultWorktreeRoot(slugArg(slug)))
  handle(IPC.getCurrentProject, (e) => c.getCurrentProject(e.sender.id))
  handle(IPC.getLoadingState, (e) => c.getLoadingState(e.sender.id))
  handle(IPC.getGitSnapshot, (e) => c.getGitSnapshot(e.sender.id))
  handle(IPC.getTaskChanges, (e, taskId) => c.getTaskChanges(e.sender.id, z.string().min(1).parse(taskId)))
  handle(IPC.listRepoBranches, (_e, repo: unknown) => c.listRepoBranches(parse(absPath, repo, 'repoPath')))
  handle(IPC.compareGitBranches, (e, dir: unknown, a: unknown, b: unknown) =>
    c.compareGitBranches(e.sender.id, parse(z.string().max(1000).nullable(), dir, 'dir'), parse(z.string().min(1).max(200), a, 'a'), parse(z.string().min(1).max(200), b, 'b'))
  )
  handle(IPC.gitFetch, (e) => c.gitFetch(e.sender.id))
  handle(IPC.repoSubRepos, (_e, repoPath: unknown, worktreeRoot: unknown) => c.lifecycle.repoSubRepos(parse(absPath, repoPath, 'repoPath'), parse(z.string().max(4000).optional(), worktreeRoot, 'worktreeRoot')))
  handle(IPC.subRepoAddCheck, (_e, req: unknown) => c.lifecycle.subRepoAddCheck(parse(subRepoAddRequest, req, 'req')))
  handle(IPC.repoBranchCheck, (_e, req: unknown) => c.lifecycle.repoBranchCheck(parse(repoBranchRequest, req, 'req')))
  handle(IPC.subReposView, (e) => c.subRepoList(e.sender.id).view())
  handle(IPC.subReposRescan, (e) => c.subRepoList(e.sender.id).rescan())
  handle(IPC.subReposRemoveGone, (e, paths: unknown) => c.subRepoList(e.sender.id).removeGone(parse(z.array(subRepoPath).min(1).max(MAX_SUB_REPOS), paths, 'paths')))
  handle(IPC.subRepoRetry, (e, path: unknown, opts: unknown) => c.subRepoList(e.sender.id).retry(parse(subRepoPath, path, 'path'), parse(z.object({ remote: remoteName.optional(), lastFetch: z.boolean().optional() }).strict(), opts, 'opts')))
  handle(IPC.subRepoLegacy, (e, path: unknown, create: unknown) => c.subRepoList(e.sender.id).decideLegacy(parse(subRepoPath, path, 'path'), parse(z.boolean(), create, 'create')))
  handle(IPC.subRepoConvert, (e, path: unknown, role: unknown) => c.subRepoConvert(e.sender.id, parse(subRepoPath, path, 'path'), parse(z.string().min(1).max(200), role, 'role')))
  handle(IPC.taskSubRepos, (e, id: unknown) => c.taskSubRepos(e.sender.id, parse(z.string().regex(/^TK-\d+$/), id, 'taskId')))
  handle(IPC.markTaskReleased, (e, id: unknown) => c.markTaskReleased(e.sender.id, parse(z.string().regex(/^TK-\d+$/), id, 'taskId')))
  handle(IPC.updateTaskDispatch, (e, id: unknown, patch: unknown) =>
    c.updateTaskDispatch(
      e.sender.id,
      parse(z.string().regex(/^TK-\d+$/), id, 'taskId'),
      parse(z.object({ level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional(), tentative: z.boolean().optional() }).strict(), patch, 'patch')
    )
  )
  handle(IPC.getDispatchWaits, () => c.getDispatchWaits())
  handle(IPC.updateTaskTiming, (e, id: unknown, patch: unknown) =>
    c.updateTaskTiming(
      e.sender.id,
      parse(z.string().regex(/^TK-\d+$/), id, 'taskId'),
      parse(
        z.object({ schedule: z.object({ window: z.string().max(20), tz: z.string().max(64).optional() }).nullable().optional(), notBefore: z.string().max(40).nullable().optional() }),
        patch,
        'patch'
      )
    )
  )
  handle(IPC.setTaskBlocked, (e, id: unknown, wf: unknown) =>
    c.setTaskBlocked(
      e.sender.id,
      parse(z.string().regex(/^TK-\d+$/), id, 'taskId'),
      parse(z.object({ discussions: z.array(z.string().regex(/^D-\d+$/)).max(20).optional(), reason: z.string().max(500).optional(), note: z.string().max(500).optional() }), wf, 'waitFor')
    )
  )
  handle(IPC.startTaskNow, (e, id: unknown, seen: unknown) =>
    c.startTaskNow(e.sender.id, parse(z.string().regex(/^TK-\d+$/), id, 'taskId'), parse(z.array(z.string().max(5000)).max(50), seen, 'seen'))
  )
  const phaseId = z.string().regex(/^P-\d+$/)
  const phaseDate = z.string().max(10)
  handle(IPC.listPhases, (e) => c.listPhases(e.sender.id))
  handle(IPC.search, (e, query: unknown, tab: unknown) => c.search.search(e.sender.id, parse(z.string().max(500), query, 'query'), parse(z.enum(SEARCH_TABS), tab, 'tab')))
  handle(IPC.searchRecent, (e) => c.search.searchRecent(e.sender.id))
  handle(IPC.searchRecordRecent, (e, ref: unknown) => c.search.searchRecordRecent(e.sender.id, parse(z.string().min(1).max(300), ref, 'ref')))
  handle(IPC.getPhaseStats, (e, id: unknown) => c.getPhaseStats(e.sender.id, parse(phaseId, id, 'id')))
  handle(IPC.createPhase, (e, input: unknown) =>
    c.createPhase(
      e.sender.id,
      parse(z.object({ title: z.string().min(1).max(200), goal: z.string().max(20000).optional(), order: z.number().finite().optional(), targetDate: phaseDate.optional() }), input, 'input')
    )
  )
  handle(IPC.updatePhase, (e, id: unknown, patch: unknown) =>
    c.updatePhase(
      e.sender.id,
      parse(phaseId, id, 'id'),
      parse(
        z.object({
          title: z.string().min(1).max(200).optional(),
          goal: z.string().max(20000).optional(),
          order: z.number().finite().optional(),
          status: z.enum(['planned', 'active', 'done', 'archived']).optional(),
          targetDate: phaseDate.optional(),
          summary: z.string().max(20000).optional(),
          autoAdvance: z.boolean().optional()
        }),
        patch,
        'patch'
      )
    )
  )
  handle(IPC.startPhase, (e, id: unknown) => c.startPhase(e.sender.id, parse(phaseId, id, 'id')))
  handle(IPC.setTaskPhase, (e, id: unknown, phase: unknown) => c.setTaskPhase(e.sender.id, parse(z.string().regex(/^TK-\d+$/), id, 'taskId'), parse(phaseId.nullable(), phase, 'phase')))
  handle(IPC.addTaskComment, (e, id: unknown, body: unknown) => c.addTaskComment(e.sender.id, parse(z.string().regex(/^TK-\d+$/), id, 'taskId'), parse(z.string().min(1).max(20000), body, 'body')))
  handle(IPC.setTerminalViewed, (e, name: unknown) => c.setTerminalViewed(e.sender.id, parse(z.string().min(1).max(200).nullable(), name, 'name')))
  const monitorName = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/)
  handle(IPC.listMonitors, (e) => c.listMonitors(e.sender.id))
  handle(IPC.getMonitor, (e, name: unknown) => c.getMonitor(e.sender.id, parse(monitorName, name, 'name')))
  const lines = z.number().int().min(1).max(100000)
  handle(IPC.createMonitor, (e, input: unknown) =>
    c.createMonitor(
      e.sender.id,
      parse(
        z.object({
          name: z.string().min(1).max(100), // 显示名（规则由服务端 validateDisplayName 校验）
          model: z.string().regex(/^[A-Za-z0-9][\w.:[\]-]{0,99}$/).optional(),
          script: z.string().min(1).max(200_000),
          instructions: z.string().min(1).max(200_000),
          debounceSec: z.number().int().min(1).max(86_400).optional(),
          minIntervalSec: z.number().int().min(0).max(86_400).optional(),
          maxBatchLines: lines.optional()
        }),
        input,
        'input'
      )
    )
  )
  handle(IPC.updateMonitor, (e, name: unknown, patch: unknown) =>
    c.updateMonitor(
      e.sender.id,
      parse(monitorName, name, 'name'),
      parse(
        z.object({
          displayName: z.string().max(100).optional(),
          script: z.string().min(1).max(200_000).optional(),
          instructions: z.string().min(1).max(200_000).optional(),
          enabled: z.boolean().optional(),
          debounceSec: z.number().int().min(1).max(86_400).optional(),
          minIntervalSec: z.number().int().min(0).max(86_400).optional(),
          maxBatchLines: lines.optional()
        }),
        patch,
        'patch'
      )
    )
  )
  handle(IPC.archiveMonitor, (e, name: unknown) => c.archiveMonitor(e.sender.id, parse(monitorName, name, 'name')))
  handle(IPC.readMonitorHistory, (e, name: unknown, kind: unknown, version: unknown) =>
    c.readMonitorHistory(e.sender.id, parse(monitorName, name, 'name'), parse(z.enum(['script', 'instructions']), kind, 'kind'), parse(z.string().regex(/^\d{8}T\d+Z$/), version, 'version'))
  )
  handle(IPC.approveMonitor, (e, name: unknown) => c.approveMonitor(e.sender.id, parse(monitorName, name, 'name')))
  handle(IPC.revertMonitor, (e, name: unknown, kind: unknown, version: unknown) =>
    c.revertMonitor(e.sender.id, parse(monitorName, name, 'name'), parse(z.enum(['script', 'instructions']), kind, 'kind'), parse(z.string().regex(/^\d{8}T\d+Z$/), version, 'version'))
  )
  handle(IPC.restartMonitor, (e, name: unknown) => c.restartMonitor(e.sender.id, parse(monitorName, name, 'name')))
  const schedulerId = z.string().regex(/^S-\d+$/)
  handle(IPC.listSchedulers, (e) => c.listSchedulers(e.sender.id))
  handle(IPC.getScheduler, (e, id: unknown) => c.getScheduler(e.sender.id, parse(schedulerId, id, 'id')))
  handle(IPC.setSchedulerEnabled, (e, id: unknown, enabled: unknown) => c.setSchedulerEnabled(e.sender.id, parse(schedulerId, id, 'id'), parse(z.boolean(), enabled, 'enabled')))
  handle(IPC.runSchedulerNow, (e, id: unknown) => c.runSchedulerNow(e.sender.id, parse(schedulerId, id, 'id')))
  handle(IPC.renameScheduler, (e, id: unknown, name: unknown) => c.renameScheduler(e.sender.id, parse(schedulerId, id, 'id'), parse(z.string().trim().min(1).max(64), name, 'name')))
  handle(IPC.updateScheduler, (e, id: unknown, patch: unknown) =>
    c.updateScheduler(
      e.sender.id,
      parse(schedulerId, id, 'id'),
      parse(
        z.object({
          cron: z.string().min(1).max(64).optional(),
          tz: z.string().max(64).optional(),
          task: z
            .object({
              title: z.string().min(1).max(200).optional(),
              body: z.string().max(100_000).optional(),
              priority: z.enum(['P0', 'P1', 'P2']).optional(),
              level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional()
            })
            .optional(),
          skipIfOpen: z.boolean().optional()
        }),
        patch,
        'patch'
      )
    )
  )
  handle(IPC.archiveScheduler, (e, id: unknown) => c.archiveScheduler(e.sender.id, parse(schedulerId, id, 'id')))
  handle(IPC.retryLoading, (e) => c.retryLoading(e.sender.id))
  handle(IPC.dismissLoading, (e) => c.dismissLoading(e.sender.id))
  handle(IPC.openLogs, () => c.openLogs())
  handle(IPC.listAppErrors, () => c.listAppErrors())
}
