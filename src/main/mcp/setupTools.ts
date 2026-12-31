import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { MODEL_SLOTS } from '../../shared/modelProfiles'
import { draftSummary, type DraftOp, type SetupDraft } from '../../shared/setupDraft'
import { parsePortableField, type PortableExtraKey, type PortableProjectSettings } from '../../shared/projectSettingsFile'
import type { CreateProjectOptions, CreateProjectResult } from '../../shared/ipc'
import { MAIN_REPO } from '../../shared/repoBranch'
import { baseBranchAsk } from '../../shared/projectPreflight'
import { NOT_TRUSTED_CODE } from '../project/setupAssistant'
import { registerGitTools } from '../research/assistantTools'
import type { GitReader } from '../research/gitRead'

/**
 * 建项目助手（D-96 场景一，TK-472）的专用 MCP 工具：只改窗口里的预览草案，绝不写看板。
 * 与团队会话的工具（tools.ts）完全分开：助手会话只能看到这里注册的 setup_* 工具。
 */

/** 助手会话 MCP 地址里的「项目」段：不是合法的项目标识（项目标识必须以字母开头），不会与真实项目冲突 */
export const SETUP_MCP_PROJECT = '_setup'

/** 用草案创建项目的选项（setup_create 与界面按钮相同） */
export type SetupCreateOptions = Omit<CreateProjectOptions, 'setupAssistantId'>

export interface SetupToolContext {
  /** 助手会话 id（setup-N） */
  id: string
  get(): SetupDraft
  /** 当前所选仓库的只读 git 查询 */
  git(): GitReader
  /** 应用一个修改并推送给界面；不合法时抛错，草案不变 */
  apply(op: DraftOp): Promise<SetupDraft>
  /** 用当前草案创建项目（与界面「创建项目」按钮同一条路径；成功后助手会话随即结束） */
  create(opts: SetupCreateOptions): Promise<CreateProjectResult>
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

export function registerSetupTools(server: McpServer, ctx: SetupToolContext): void {
  const run = async (fn: () => Promise<SetupDraft>): Promise<ToolResult> => {
    try {
      return { content: [{ type: 'text', text: `已更新预览。\n${draftSummary(await fn())}` }] }
    } catch (e) {
      return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
    }
  }

  registerGitTools(server, { git: ctx.git, redact: (text) => text, refDefault: 'HEAD' })
  server.registerTool('git_branches', { description: '当前分支与本地、远端分支列表，每个附最新提交', inputSchema: {} }, async (): Promise<ToolResult> => {
    try {
      return { content: [{ type: 'text', text: await ctx.git().branches() }] }
    } catch (e) {
      return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
    }
  })

  server.registerTool(
    'setup_get',
    { description: '查看右侧预览里的草案全文：先是全部设置的摘要（仓库目录、名称、标识、主 / 发布分支、目标、图标、worktree 目录与初始化、合并检查、模型 Profile，未填的注明默认值），再是完整 JSON（含 D-1 需求初稿、讨论与任务草案及其 key）。用户可能在预览里改过，修改前先看一遍', inputSchema: {} },
    () => ({ content: [{ type: 'text', text: `${draftSummary(ctx.get())}\n\n${JSON.stringify(ctx.get(), null, 2)}` }] })
  )

  const icon = z.union([z.object({ kind: z.literal('library').optional(), name: z.string(), color: z.string() }).strict(), z.object({ kind: z.literal('file'), path: z.string() }).strict()])
  const mergeChecks = z
    .object({
      commands: z.array(z.string()),
      tiers: z.array(z.object({ name: z.string(), when: z.array(z.string()), commands: z.array(z.string()) }).strict()).optional(),
      full: z.object({ commands: z.array(z.object({ run: z.string(), retry: z.string().optional() }).strict()), nightly: z.boolean().optional(), nightlyAt: z.string().optional() }).strict().optional(),
      verify: z.object({ enabled: z.boolean().optional(), required: z.array(z.string()), groups: z.array(z.object({ name: z.string(), files: z.array(z.string()), run: z.string() }).strict()), reference: z.string().optional(), slot: z.enum(MODEL_SLOTS).optional() }).strict().optional(),
      notes: z.string().optional(),
      quick: z.object({ commands: z.array(z.string()).optional(), testCommand: z.string().optional(), testFiles: z.array(z.string()).optional() }).strict().optional()
    })
    .strict()
  // 主题色 / Artifact 目录 / 附加提示词 / 自动休眠 / 会话列表（TK-23）：结构与限制和仓库的项目设置文件同一套，交给共享的解析器校验
  const portable = <K extends PortableExtraKey>(key: K): z.ZodType<NonNullable<PortableProjectSettings[K]>> =>
    z.unknown().transform((v, ctx) => {
      try {
        return parsePortableField(key, v)
      } catch (e) {
        ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : String(e) })
        return z.NEVER
      }
    })

  server.registerTool(
    'setup_settings',
    {
      description: [
        '修改项目设置（只传要改的字段，部分更新；字符串字段传空串 = 恢复默认，icon / mergeChecks 等对象字段传 null = 恢复默认）。改之前先用 setup_get 看当前值（用户可能在预览里改过）。校验失败会返回原因：请在对话里说明并追问，不要编造值。字段：',
        '- name：项目名称。',
        '- mainBranch：主工作分支，所有任务最终合并进它；必须先和用户确认（不存在时创建项目会询问从哪个分支建）。',
        '- goal：项目目标，一两句话（Markdown）。',
        '- slug：项目标识（小写字母开头，仅含 a-z 0-9 -，长度 2-31）；默认按名称 / 仓库目录名自动生成，一般不用改。',
        '- repoPath：仓库目录（绝对路径，必须直接包含 .git 目录，worktree 不行）。会先按新建项目预检校验（是 git 仓库、有提交），不通过就报错且不切换（仓库还没被 Claude Code 信任不拦切换：界面上会出现「去信任」卡片，信任前只是不能创建项目）；通过后本助手进程会在新目录重启，你会收到一条交接消息。改之前必须先向用户复述新旧路径并得到确认。',
        '- releaseBranch：发布分支；默认与主工作分支相同。',
        '- icon：项目图标，{name, color}（图标库键名与预设底色）或 {kind:"file", path}（仓库内图片的相对路径）；默认按名称与标识自动生成。',
        '- worktreeRoot：agent 的 worktree 根目录（绝对路径）；默认 ~/.flagship/worktrees/<标识>。',
        '- worktreeSetup：每个新 worktree 创建后执行一次的初始化命令（bash -lc，相对仓库根或绝对路径）；默认不配置。',
        '- mergeChecks：合并前检查 {commands（默认档，至少一条）, tiers?[{name, when[glob], commands[]}], full?{commands[{run, retry?}], nightly?, nightlyAt?}（全量测试：阶段完成前自动跑，nightly=true 时每晚也跑，默认 20:00；retry 里 {files} 换成失败的测试文件）, verify?{enabled?, required[], groups[{name, files[glob], run}], reference?, slot?}（合并前验证：由验证 agent 选测试，要打开 app 自动合并才生效，新项目一般不设）, notes?, quick?{commands[], testCommand, testFiles[glob]}（小改动直改用的检查，由 app 执行，命令里 {files} 换成相关文件；都可不填）}；默认不设置，reviewer 读仓库 CLAUDE.md 的「合并前必须通过的检查」。',
        '- modelProfile：模型 Profile 名（必须是设置页里已有的静态 / 智能 Profile）；默认用全局默认 Profile，传空串或 "@default" 即默认。',
        '- themeColor：主题色（#rrggbb），字符串传空串 = 自动分配。',
        '- artifactDir：Artifact 目录（仓库内相对路径），传空串 = 不启用。',
        '- extraPrompts：附加提示词对象（键为 common / worker / 角色名，值为 markdown），传 null = 清除。',
        '- autoHibernate：项目空闲自动休眠 {enabled?, idleMin?}，传 null = 默认（开启、10 分钟）。',
        '- sessions：会话列表（每项 {role, model, modelProvider, cwd, kind?, tier?, profileSlot?, contextLimit?, displayName?}），传 null = 默认会话。',
        '后五项一般只在仓库里有项目设置文件（.flagship/settings-<主工作分支>.json）时才有值：摘要里标着「来自仓库文件」的设置，除非用户要求，否则不要改动。'
      ].join('\n'),
      inputSchema: {
        name: z.string().optional(),
        mainBranch: z.string().optional(),
        goal: z.string().optional(),
        slug: z.string().optional(),
        repoPath: z.string().optional(),
        releaseBranch: z.string().optional(),
        icon: icon.nullable().optional(),
        worktreeRoot: z.string().optional(),
        worktreeSetup: z.string().optional(),
        mergeChecks: mergeChecks.nullable().optional(),
        modelProfile: z.string().optional(),
        themeColor: z.string().optional(),
        artifactDir: z.string().optional(),
        extraPrompts: portable('extraPrompts').nullable().optional(),
        autoHibernate: portable('autoHibernate').nullable().optional(),
        sessions: portable('sessions').nullable().optional()
      }
    },
    (patch) => run(() => ctx.apply({ op: 'settings', patch }))
  )

  server.registerTool(
    'setup_requirement',
    { description: '写 D-1 需求初稿（markdown 全文，覆盖原稿）：项目是什么、要达到什么、已知约束', inputSchema: { text: z.string() } },
    ({ text }) => run(() => ctx.apply({ op: 'requirement', text }))
  )

  server.registerTool(
    'setup_discussion',
    {
      description: '新增一条首批讨论草案（不传 key），或按 key（如 d1）整体改写一条。讨论用于还需要和用户商量的议题',
      inputSchema: { key: z.string().optional(), title: z.string(), body: z.string() }
    },
    ({ key, title, body }) => run(() => ctx.apply({ op: 'discussion', ...(key !== undefined ? { key } : {}), title, body }))
  )

  server.registerTool(
    'setup_task',
    {
      description:
        '新增一条首批任务草案（不传 key），或按 key（如 t1）整体改写一条。body 用「## 背景 / ## 要做什么 / ## 验收条件」结构；priority 为 P0 / P1 / P2（缺省 P1），level 为 1–5（1 最难，缺省 3）',
      inputSchema: { key: z.string().optional(), title: z.string(), body: z.string(), priority: z.enum(['P0', 'P1', 'P2']).optional(), level: z.number().int().optional() }
    },
    ({ key, title, body, priority, level }) =>
      run(() => ctx.apply({ op: 'task', ...(key !== undefined ? { key } : {}), title, body, ...(priority ? { priority } : {}), ...(level !== undefined ? { level } : {}) }))
  )

  server.registerTool(
    'setup_create',
    {
      description:
        '用右侧预览的当前内容创建项目（与界面「创建项目」按钮完全相同：整体校验、失败回滚、启动团队），成功后切到新项目、本会话随即结束。只在用户明确表示要创建时调用；调用前先用一句话复述名称、仓库路径、主工作分支、任务数，以及所有非默认的设置。失败会返回原因（如缺主工作分支、分支不存在；仓库还没被 Claude Code 信任时提示用户点聊天里的「去信任」卡片，不要重试），请在对话里说明并追问，不要自行编造设置。主工作分支不存在时，用户确认「从哪个分支创建」后传 createMainBranchFrom（本地分支名；仓库没有本地分支时传 HEAD，表示从当前提交创建）再调用。创建时会联网查远端有没有主工作分支，已有就直接用；连不上时由用户选重试（直接再调用）或按上次拉取的结果继续（useLastFetch=true）；没有 origin 时由用户选远端（remote=…）',
      inputSchema: { createMainBranchFrom: z.string().regex(/^[A-Za-z0-9][\w./-]{0,199}$/).optional(), remote: z.string().max(200).optional(), useLastFetch: z.boolean().optional() }
    },
    async ({ createMainBranchFrom, remote, useLastFetch }): Promise<ToolResult> => {
      try {
        const r = await ctx.create({ ...(createMainBranchFrom ? { createMainBranchFrom } : {}), ...(remote ? { remote } : {}), ...(useLastFetch ? { lastFetch: [MAIN_REPO] } : {}) })
        if (r.ok) return { content: [{ type: 'text', text: '项目已创建，团队正在启动，窗口已切到新项目；本会话即将结束，不需要再做什么。' }] }
        if (r.code === NOT_TRUSTED_CODE) {
          return { content: [{ type: 'text', text: `${r.message}请在对话里提示用户点聊天里「去信任」卡片上的按钮完成确认；不要自行重试 setup_create，用户确认后再创建。` }], isError: true }
        }
        const text =
          r.code === 'BRANCH_MISSING' && r.branch
            ? `主工作分支 ${r.branch} 不存在。${baseBranchAsk(r.baseBranches, r.suggestedBase)}确认后用 setup_create(createMainBranchFrom=…) 再调用`
            : r.code === 'REMOTE_UNREACHABLE'
              ? `${r.message}\n不要当成远端没有这个分支。请问用户：重试（再调用一次），还是按上次拉取的结果继续（useLastFetch=true）？`
              : r.code === 'REMOTE_CHOICE'
                ? `${r.message}\n可选的远端：${(r.remotes ?? []).join('、')}。请问用户用哪个，再用 setup_create(remote=…) 调用`
                : `创建失败：${r.message}`
        return { content: [{ type: 'text', text }], isError: true }
      } catch (e) {
        return { content: [{ type: 'text', text: `创建失败：${e instanceof Error ? e.message : String(e)}` }], isError: true }
      }
    }
  )

  server.registerTool(
    'setup_remove',
    { description: '按 key 删除一条讨论或任务草案', inputSchema: { key: z.string() } },
    ({ key }) => run(() => ctx.apply({ op: 'remove', key }))
  )
}
