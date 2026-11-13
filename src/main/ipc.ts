import { isAbsolute } from 'node:path'
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { IPC } from '../shared/ipc'
import type { ProjectConfig } from '../shared/types'
import type { AppController } from './appController'
import { BUILTIN_PROFILES } from './session/envProfile'
import { defaultSessions, defaultWorktreeRoot, validateSlug } from './store/projectStore'

// ---- 入参校验：renderer 传来的一切都视为不可信 ----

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
    envProfile: z.string().refine((p) => Object.hasOwn(BUILTIN_PROFILES, p), '未知的 env profile')
  })
  .strict()
const projectConfig = z
  .object({
    slug: z.string(),
    name: z.string().trim().min(1, '项目名称不能为空').max(200),
    repoPath: absPath,
    mainBranch: z.string().min(1).max(200),
    goal: z.string().max(MAX_TEXT),
    worktreeRoot: absPath,
    sessions: z.array(sessionConfig).min(1)
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const roles = cfg.sessions.map((s) => s.role)
    if (new Set(roles).size !== roles.length) ctx.addIssue({ code: 'custom', message: '角色名不能重复' })
    if (!roles.includes('triage')) ctx.addIssue({ code: 'custom', message: '必须包含 triage 角色' })
  })
// 作为 git branch 的基线参数：禁止以 - 开头
const createProjectOpts = z
  .object({ createMainBranchFrom: z.string().regex(/^[A-Za-z0-9][\w./-]{0,199}$/, '基线分支名不合法').optional() })
  .strict()
  .optional()
const name = z.string().min(1).max(200)
const text = z.string().min(1).max(MAX_TEXT)
const ptyData = z.string().max(MAX_TEXT)
const dim = z.number().int().min(1).max(1000)
const discussionId = z.string().regex(/^D-\d+$/, '讨论编号不合法')
const discussionStatus = z.enum(['needs-user', 'discussing', 'settled'])
const sessionAction = z.enum(['start', 'stop', 'restart'])
const afterSeq = z.number().int().min(0).optional()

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
  handle(IPC.createProject, (_e, cfg: unknown, opts: unknown) => {
    const parsed: ProjectConfig = parse(projectConfig, cfg, 'cfg')
    validateSlug(parsed.slug)
    return c.createProject(parsed, parse(createProjectOpts, opts ?? undefined, 'opts'))
  })
  handle(IPC.openProject, (_e, slug: unknown) => c.openProject(slugArg(slug)))
  handle(IPC.getSessions, () => c.getSessions())
  handle(IPC.sessionAction, (_e, r: unknown, a: unknown) =>
    c.sessionAction(parse(role, r, 'role'), parse(sessionAction, a, 'action'))
  )
  handle(IPC.ptySnapshot, (_e, n: unknown) => c.ptySnapshot(parse(name, n, 'name')))
  handle(IPC.ptyWrite, (_e, n: unknown, d: unknown) => c.ptyWrite(parse(name, n, 'name'), parse(ptyData, d, 'data')))
  handle(IPC.ptyResize, (_e, n: unknown, cols: unknown, rows: unknown) =>
    c.ptyResize(parse(name, n, 'name'), parse(dim, cols, 'cols'), parse(dim, rows, 'rows'))
  )
  handle(IPC.listEvents, (_e, s: unknown) => c.listEvents(parse(afterSeq, s ?? undefined, 'afterSeq')))
  handle(IPC.listDiscussions, () => c.listDiscussions())
  handle(IPC.listTasks, () => c.listTasks())
  handle(IPC.replyDiscussion, (_e, id: unknown, body: unknown, status: unknown) =>
    c.replyDiscussion(
      parse(discussionId, id, 'id'),
      parse(text, body, 'body'),
      parse(discussionStatus.optional(), status ?? undefined, 'status')
    )
  )
  handle(IPC.setDiscussionStatus, (_e, id: unknown, status: unknown) =>
    c.setDiscussionStatus(parse(discussionId, id, 'id'), parse(discussionStatus, status, 'status'))
  )
  handle(IPC.sendUserInput, (_e, t: unknown) => c.sendUserInput(parse(text, t, 'text')))
  handle(IPC.pickDirectory, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? undefined : r.filePaths[0]
  })
  handle(IPC.defaultSessions, () => defaultSessions())
  handle(IPC.defaultWorktreeRoot, (_e, repo: unknown) => defaultWorktreeRoot(parse(absPath, repo, 'repo')))
  handle(IPC.getCurrentProject, () => c.getCurrentProject())
  handle(IPC.listAppErrors, () => c.listAppErrors())
}
