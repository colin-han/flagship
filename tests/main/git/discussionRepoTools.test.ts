import { mkdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { RepoDocService } from '../../../src/main/discussionRepo/repoDocService'
import { startMcpServer } from '../../../src/main/mcp/mcpServer'
import type { ToolContext } from '../../../src/main/mcp/tools'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { ProjectConfig } from '../../../src/shared/types'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { makeRepo } from './artifactRepo'

/** 讨论绑定仓库文件的 MCP 工具（D-74 §5）：真实 git 仓库 + 真实 MCP 往返。 */

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

/** 调用工具的函数；client 挂在它上面（要看工具的 schema 与描述时用）。 */
type Caller = ((name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>) & { client: Client }

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })

async function setup() {
  const r = await makeRepo()
  cleanups.push(() => rm(r.root, { recursive: true, force: true }))
  await mkdir(r.dataDir, { recursive: true })
  const events = new EventLog(r.dataDir)
  const board = new BoardStore(r.dataDir, events)
  const project: ProjectConfig = {
    slug: 'p',
    name: 'P',
    repoPath: r.repo,
    mainBranch: 'develop',
    goal: 'g',
    worktreeRoot: join(r.root, 'wt'),
    sessions: [
      { role: 'architect', model: 'opus', cwd: 'repo', modelProvider: 'claude-official', workerId: 0, displayName: 'Architect' },
      { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'claude-official' }
    ]
  }
  const repoDocs = new RepoDocService({ cfg: () => project, board, git: { git: realGit(), sleep: async () => undefined, now: Date.now }, now: Date.now, setTimer: () => undefined, clearTimer: () => undefined, onChange: () => undefined, log: () => undefined })
  board.beforeSettle = (id) => repoDocs.commitDraft(id)
  const port = await freePort()
  const server = await startMcpServer({
    port,
    // 只用到讨论相关的工具：其余依赖不提供
    resolve: (_p, session) => ({ project, session, sessionNames: { architect: 'p-architect', triage: 'p-triage' }, board, events, repoDocs, currentSlug: 'p', attachmentsDir: join(r.dataDir, 'attachments') }) as unknown as ToolContext
  })
  cleanups.push(() => server.close())
  const connect = async (session: string): Promise<Caller> => {
    const c = new Client({ name: 't', version: '1' })
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/p/${session}`), { requestInit: { headers: { Authorization: 'Bearer t' } } }))
    cleanups.push(() => c.close())
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> => {
      const res = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> }
      return { text: res.content.map((x) => x.text).join('\n'), isError: res.isError === true }
    }
    // 调用工具的函数上挂着客户端本身（要看工具的 schema 与描述时用）
    return Object.assign(call, { client: c })
  }
  const commit = (files: Record<string, string>): Promise<void> =>
    Promise.all(Object.entries(files).map(([rel, content]) => r.put(rel, content))).then(() => {
      r.git('add', '-A')
      r.git('commit', '-q', '-m', 'edit')
    })
  return { ...r, board, connect, commit, subjects: (): string[] => r.git('log', '--format=%s').trim().split('\n') }
}

describe('讨论绑定仓库文件的 MCP 工具（D-74）', () => {
  it(
    'discussion_bind / discussion_get / discussion_list(bound) / discussion_update_topic / 定论入库与冲突',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/plan.md': '# 计划\n第一版' })
      const arch = await t.connect('p-architect')
      const triage = await t.connect('p-triage')
      expect((await arch('discussion_create', { title: '计划', body: '', needsUser: false })).text).toContain('D-1')
      const bound = await arch('discussion_bind', { id: 'D-1', repoPath: 'docs/plan.md' })
      expect(bound.text).toContain('主题显示文件内容')
      // triage 不能绑定
      expect(await triage('discussion_bind', { id: 'D-1', repoPath: null })).toMatchObject({ isError: true })

      let got = await arch('discussion_get', { id: 'D-1' })
      expect(got.text).toContain('绑定文件：docs/plan.md（主题跟随仓库文件）')
      expect(got.text).toContain('第一版')
      // 文件被别的提交改了：读取前先同步，不用等轮询
      await t.commit({ 'docs/plan.md': '# 计划\n第二版' })
      got = await triage('discussion_get', { id: 'D-1' })
      expect(got.text).toContain('第二版')

      // 同一文件不能绑第二个讨论：创建时带 repoPath 直接拒绝，不留下半成品讨论
      const dup = await arch('discussion_create', { title: '重复', body: 'x', needsUser: false, repoPath: 'docs/plan.md' })
      expect(dup).toMatchObject({ isError: true })
      expect(dup.text).toContain('已绑定讨论 D-1')
      expect(await t.board.listDiscussions()).toHaveLength(1)
      // 创建时绑定一个还不存在的文件：body 成为草稿
      const created = await arch('discussion_create', { title: '新文档', body: '# 新文档', needsUser: false, repoPath: 'docs/new.md' })
      expect(created.text).toContain('D-2')
      expect(created.text).toContain('文件还不存在')
      await arch('discussion_create', { title: '普通讨论', body: '不绑定', needsUser: false })
      const list = await arch('discussion_list', { bound: true })
      expect(list.text.split('\n')).toEqual(['- D-1 [discussing] [文档] 计划 — 绑定文件：docs/plan.md（主题跟随仓库文件）', '- D-2 [discussing] [文档] 新文档 — 绑定文件：docs/new.md（草稿，未入库）'])

      const before = t.subjects()
      const upd = await arch('discussion_update_topic', { id: 'D-1', reason: '按意见改', content: '# 计划\n第三版\n\n## 结论\n按第三版执行' })
      expect(upd.text).toContain('草稿')
      expect(t.subjects()).toEqual(before)
      expect((await arch('discussion_get', { id: 'D-1' })).text).toContain('（草稿，未入库）')
      // 草稿期间文件被改：定论失败并说明下一步；合并后重新定论
      await t.commit({ 'docs/plan.md': '# 计划\n别人改的' })
      const failed = await arch('discussion_reply', { id: 'D-1', body: '定论', status: 'settled' })
      expect(failed).toMatchObject({ isError: true })
      expect(failed.text).toContain('定论失败')
      expect(failed.text).toContain('discussion_update_topic')
      got = await arch('discussion_get', { id: 'D-1' })
      expect(got.text).toContain('状态：discussing')
      expect(got.text).toContain('仓库里的文件已有更新')
      expect(got.text).toContain('定论前请读取集成目录里的最新文件')
      await arch('discussion_update_topic', { id: 'D-1', reason: '合并仓库里的修改', content: '# 计划\n别人改的\n第三版\n\n## 结论\n按第三版执行' })
      const settled = await arch('discussion_reply', { id: 'D-1', body: '定论', status: 'settled' })
      expect(settled.isError).toBe(false)
      expect(settled.text).toContain('docs/plan.md')
      expect(t.subjects()[0]).toBe('docs(discussion): D-1 计划')
      expect(await readFile(join(t.repo, 'docs/plan.md'), 'utf8')).toBe('# 计划\n别人改的\n第三版\n\n## 结论\n按第三版执行\n')

      // 放弃草稿
      await arch('discussion_update_topic', { id: 'D-1', reason: '试一下', content: '# 计划\n不要了' })
      const back = await arch('discussion_update_topic', { id: 'D-1', reason: '放弃', discardDraft: true })
      expect(back.text).toContain('已放弃')
      expect((await arch('discussion_get', { id: 'D-1' })).text).toContain('第三版')
      // 改路径与解除
      expect((await arch('discussion_bind', { id: 'D-1', repoPath: 'specs/plan.md' })).text).toContain('移动到 specs/plan.md')
      expect(t.git('ls-files', 'specs', 'docs').trim()).toBe('specs/plan.md')
      expect((await arch('discussion_bind', { id: 'D-1', repoPath: null })).text).toContain('已解除')
      expect((await arch('discussion_list', { bound: true })).text).not.toContain('D-1')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '文本文件（本机看板 D-7）：创建时绑定、discussion_get 给原文全文、format="text" 改主题成草稿、定论不要求结论段并提交 chore(discussion)；不能绑定的文件报错',
    async () => {
      const t = await setup()
      await t.commit({ 'src/a.ts': 'export const a = 1\n', 'src/other.ts': 'x\n', 'src/bin.ts': 'export const a = 1\n\0', 'img/logo.png': 'x' })
      const arch = await t.connect('p-architect')
      const triage = await t.connect('p-triage')
      // schema：format 含 text；描述里写明了新规则
      const tools = await triage.client.listTools()
      const update = tools.tools.find((x) => x.name === 'discussion_update_topic') as unknown as { inputSchema: { properties: { format: { enum: string[] } } }; description?: string }
      expect(update.inputSchema.properties.format.enum).toEqual(['md', 'html', 'text'])
      for (const name of ['discussion_create', 'discussion_bind', 'discussion_update_topic']) expect((tools.tools.find((x) => x.name === name)?.description ?? '')).toContain('不经过任务分支和合并检查')
      // 创建时绑定已有的文本文件：body 留空，主题直接显示文件内容
      const created = await arch('discussion_create', { title: 'a', body: '', needsUser: false, repoPath: 'src/a.ts' })
      expect(created.text).toContain('主题显示文件内容')
      // 讨论已有 md 主题：不能绑文本文件，并说明怎么做
      const m3 = await arch('discussion_create', { title: 'y', body: '已有主题', needsUser: false, repoPath: 'src/other.ts' })
      expect(m3.text).toContain('主题是 md 格式，不能绑定 text 文件 src/other.ts')
      expect(m3.text).toContain('format="text"')
      // 含不可见字符的文本文件、图片：不能绑定，创建时直接拒绝，不留下半成品讨论
      const bin = await arch('discussion_create', { title: 'bin', body: '', needsUser: false, repoPath: 'src/bin.ts' })
      expect(bin).toMatchObject({ isError: true })
      expect(bin.text).toContain('src/bin.ts 文件含不可见字符（含 NUL 字符（二进制文件）），不能转为讨论')
      const img = await arch('discussion_create', { title: 'img', body: '', needsUser: false, repoPath: 'img/logo.png' })
      expect(img).toMatchObject({ isError: true })
      expect(img.text).toContain('图片不能绑定讨论')
      expect((await t.board.listDiscussions()).map((d) => d.repoPath)).toEqual(['src/a.ts', undefined]) // D-1 与「主题不符」那条（讨论已建、绑定失败）

      // discussion_get：text 主题给原文全文（两条标记线之间）
      let got = await arch('discussion_get', { id: 'D-1' })
      expect(got.text).toContain('主题格式：text（v2）：主题是文件原文（绑定 src/a.ts）') // v1 是空的 md 主题，绑定时镜像成 text v2
      expect(got.text).toContain('不要往里加 `## 结论` 段')
      expect(got.text).toContain('===== 文件原文开始 =====\nexport const a = 1\n\n===== 文件原文结束 =====\n\n## 讨论记录')
      // 绑定了文本文件：主题必须用 text 格式
      const wrong = await arch('discussion_update_topic', { id: 'D-1', reason: '格式不对', content: '# x' })
      expect(wrong).toMatchObject({ isError: true })
      expect(wrong.text).toContain('必须用 text 格式')
      expect((await arch('discussion_update_topic', { id: 'D-1', reason: '缺内容', format: 'text' })).text).toContain('format=text 必须提供 content')
      const upd = await arch('discussion_update_topic', { id: 'D-1', reason: '加一个导出', format: 'text', content: 'export const a = 1\nexport const b = 2' })
      expect(upd.text).toContain('（text，v3）')
      expect(upd.text).toContain('草稿，未入库')
      got = await arch('discussion_get', { id: 'D-1' })
      expect(got.text).toContain('===== 文件原文开始 =====\nexport const a = 1\nexport const b = 2\n===== 文件原文结束 =====')
      expect(got.text).toContain('（草稿，未入库）')
      // 原文里像讨论记录条目的行不会被当成提问 / 留言
      expect(got.text).toContain('## 讨论记录')
      // 定论：没有 `## 结论` 段也行，结论写在回复里；写回文件并提交 chore(discussion)
      const settled = await arch('discussion_reply', { id: 'D-1', body: '结论：保留 b 的导出', status: 'settled' })
      expect(settled.isError).toBe(false)
      expect(settled.text).toContain('主题已写入 src/a.ts')
      expect(t.subjects()[0]).toBe('chore(discussion): D-1 a')
      expect(await readFile(join(t.repo, 'src/a.ts'), 'utf8')).toBe('export const a = 1\nexport const b = 2')
      const list = await arch('discussion_list', { bound: true })
      expect(list.text.split('\n')[0]).toBe('- D-1 [settled] [文档] a — 绑定文件：src/a.ts（主题跟随仓库文件）')
      // 文件被任务合并改坏了：discussion_get 说明文件当前不能作为主题显示
      await t.commit({ 'src/a.ts': 'export const a = 1\n\u0001' })
      got = await triage('discussion_get', { id: 'D-1' })
      expect(got.text).toContain('src/a.ts 当前不能作为主题显示：文件当前不能作为主题显示（含控制字符（U+0001））')
      expect(got.text).toContain('改它请走任务')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    'artifact_* 工具已取消：一律返回错误并指向对应的讨论工具',
    async () => {
      const t = await setup()
      const arch = await t.connect('p-architect')
      for (const [tool, hint] of [
        ['artifact_list', 'discussion_list(bound=true)'],
        ['artifact_get', 'discussion_get'],
        ['artifact_reply', 'discussion_reply'],
        ['artifact_write', 'discussion_update_topic'],
        ['artifact_rename', 'discussion_bind']
      ] as const) {
        const r = await arch(tool, { doc: 'plan.md', body: 'x', files: [{ path: 'plan.md', content: 'x' }], summary: 's', newPath: 'b.md' })
        expect(r.isError).toBe(true)
        expect(r.text).toContain('已取消（D-74）')
        expect(r.text).toContain(hint)
      }
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
