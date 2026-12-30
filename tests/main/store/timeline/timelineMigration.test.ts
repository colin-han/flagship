import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendForm, assembleAnswer, formatMinute, type FormQuestion } from '@flagship/board-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { seedTextTopic } from '../../../helpers/legacyTextTopic'
import { registerTools, type ToolContext } from '../../../../src/main/mcp/tools'
import { BoardStore } from '../../../../src/main/store/boardStore'
import { EventLog } from '../../../../src/main/store/eventLog'
import { openTimeline } from '../../../../src/main/store/timeline/openTimeline'
import { decodeEvent, encodeEvent, joinLog, splitLog } from '../../../../src/main/store/timeline/records'
import { TimelineDb } from '../../../../src/main/store/timeline/timelineDb'
import { ensureTimeline, exportTimeline } from '../../../../src/main/store/timeline/timelineMigration'
import { closeTimeline, timelineOf } from '../../../../src/main/store/timeline/timelineStore'
import type { FlagshipEvent } from '../../../../src/shared/types'

const Q: FormQuestion[] = [{ id: 'color', prompt: '选哪个颜色', type: 'single', options: ['红', '蓝'] }]
let root: string
let dir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'timeline-'))
  dir = join(root, 'demo')
})
afterEach(async () => {
  vi.useRealTimers()
  closeTimeline(dir)
  await rm(root, { recursive: true, force: true })
})

const open = (d = dir): { events: EventLog; board: BoardStore } => {
  const events = new EventLog(d)
  return { events, board: new BoardStore(d, events) }
}
/** 界面和 agent 能读到的全部内容。 */
const snapshot = async (d = dir): Promise<string> => {
  const { events, board } = open(d)
  return JSON.stringify([await events.list(), await board.listDiscussions(), await board.listTasks()])
}
/** 目录下全部看板文件与事件文件的内容。 */
async function files(d = dir): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const sub of ['', 'discussions', 'tasks']) {
    for (const e of await readdir(join(d, sub), { withFileTypes: true }).catch(() => [])) if (e.isFile() && /\.(md|jsonl)$/.test(e.name)) out[join(sub, e.name)] = await readFile(join(d, sub, e.name), 'utf8')
  }
  return out
}

/** agent 工具的输出。 */
async function toolOutputs(): Promise<string[]> {
  const { events, board } = open()
  const server = new McpServer({ name: 't', version: '1' })
  const none = { sync: async () => undefined, get: () => undefined }
  registerTools(server, { project: { slug: 'demo', name: 'Demo', repoPath: '/repo', mainBranch: 'develop', sessions: [] }, session: 'demo-architect', sessionNames: { architect: 'demo-architect' }, board, events, currentSlug: 'demo', repoDocs: new Proxy(none, { get: (t, k) => t[k as keyof typeof t] ?? (async () => undefined) }) } as unknown as ToolContext)
  const client = new Client({ name: 't', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  const out: string[] = []
  for (const [name, args] of [['discussion_list', {}], ['discussion_get', { id: 'D-1' }], ['discussion_get', { id: 'D-2' }], ['discussion_get', { id: 'D-3' }], ['task_list', {}], ['task_get', { id: 'TK-1' }]] as const) {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
    expect(r.isError, r.content[0]?.text).not.toBe(true)
    out.push(r.content.map((c) => c.text).join('\n'))
  }
  await client.close()
  return out
}

/** 一个有各种内容的旧格式项目。 */
async function seed(): Promise<void> {
  const { events, board } = open()
  await events.append({ actor: 'user', kind: 'user_input', text: '你好\u2028第二行', attachments: [{ n: 1, path: '/repo/a.png', mime: 'image/png' }], mentions: ['architect'] })
  await events.append({ actor: 'flagship-triage', kind: 'message_to_user', text: '收到', inputSeq: 1 })
  const tricky = '看这段：\n\n```md\n### 2026-01-01 10:00 · someone\n\n不是条目\n```\n\n### 不是条目的小标题\n\n结尾'
  await board.createDiscussion({ title: 'Form', body: '# 主题\n', createdBy: 'flagship-architect', needsUser: true, questionEntry: appendForm('请选择', Q) })
  await board.replyDiscussion('D-1', 'user', assembleAnswer('entry-0', Q, { color: { picked: [1], text: '' } }, ''))
  // 同一分钟内多条，作者相同
  for (const t of ['第一条', tricky, '第三条']) await board.replyDiscussion('D-1', 'user', t)
  await board.updateTopic('D-1', 'user', { format: 'md', content: '# 新主题\n' }, '改写')
  await board.createDiscussion({ title: 'Html', body: '主题', createdBy: 'user', needsUser: false })
  await board.replyDiscussion('D-2', 'user', '> 按行意见 src/a.ts:12\n\n这里要改')
  await board.updateTopic('D-2', 'user', { format: 'html', files: [{ path: 'index.html', content: '<!doctype html><html><head><title>t</title></head><body><h1>主题</h1></body></html>' }] }, '改成 html')
  await board.createDiscussion({ title: 'Text', body: '主题', createdBy: 'user', needsUser: false })
  await seedTextTopic(board, 'D-3', '## 讨论记录\n\n### 2026-01-01 10:00 · x\n\n文件原文\n')
  await board.replyDiscussion('D-3', 'user', '文本主题的回复')
  // 旧格式的选择题
  await board.replyDiscussion('D-2', 'user', '请选择：\n\n1. 方案甲\n2. 方案乙')
  await board.createTask({ title: 'Task', body: '## 背景\n', priority: 'P1', createdBy: 'user', level: 3 })
  await board.addComment('TK-1', 'user', '留言一', {})
  await board.addComment('TK-1', 'user', '留言二\n\n### 2026-01-01 10:00 · x', { replyTo: 1 })
  await events.append({ actor: 'x', kind: 'error', text: '出错', level: 'warning', unknownField: { a: 1 } } as never)
}

describe('记录与旧格式互转', () => {
  it('事件往返后内容与字段先后都不变，未知字段保留', () => {
    const list = [
      { seq: 1, ts: 't', actor: 'a', kind: 'user_input', text: 'x', replyTo: { seq: 3 }, projectConfirmed: true },
      { seq: 2, ts: 't', actor: 'a', kind: 'error', level: 'error', text: '@D-1', ref: 'D-1', attachments: [{ n: 1, path: '/repo/a', mime: 'x' }], z: null },
      { seq: 3, ts: 't', actor: 'a', kind: 'task_updated', ref: 'TK-1', text: '' },
      { seq: 4, ts: 't', actor: 'a', kind: 'user_input', attachments: [], text: 'x' }
    ] as unknown as FlagshipEvent[]
    for (const e of list) expect(JSON.stringify(decodeEvent(encodeEvent(e)))).toBe(JSON.stringify(e))
  })

  it.each([
    ['标准写法', '主题\n\n## 讨论记录\n\n### 2026-01-01 10:00 · user\n\n甲\n\n### 2026-01-01 10:00 · user\n\n乙\n'],
    ['多余空行与 CRLF', '主题\n\n## 讨论记录\n\n\n### 2026-01-01 10:00 · user\r\n\r\n甲  \n\n\n\n### 2026-01-01 10:01 · a b \n乙'],
    ['空正文', '主题\n\n## 讨论记录\n\n### 2026-01-01 10:00 · user\n\n\n\n### 2026-01-01 10:00 · user\n'],
    ['代码块里的标题', '```\n## 讨论记录\n### 2026-01-01 10:00 · x\n```\n\n## 讨论记录\n\n### 2026-01-01 10:00 · user\n\n~~~\n### 2026-01-01 10:00 · y\n~~~\n']
  ])('讨论正文拆开再拼回逐字相同：%s', (_n, body) => {
    const s = splitLog(body)
    expect(s?.entries.length).toBeGreaterThan(0)
    expect(joinLog(`${s?.base}\n`, s?.entries ?? [])).toBe(body)
  })
})

describe('迁移', () => {
  it('读到的内容不变；条数对上；旧记录移走、备份完整；重复打开不再迁移', async () => {
    await seed()
    const before = await snapshot()
    const old = await files()
    const r = await ensureTimeline(dir)
    expect(r).toMatchObject({ comments: 2, looseComments: 0, unreadable: 0, renumbered: 0, skippedFiles: [] })
    // 创建讨论时自带的题目没有单独的事件
    expect(r?.looseEntries).toBe(1)
    expect(await snapshot()).toBe(before)
    const now = await files()
    expect(now['events.jsonl']).toBeUndefined()
    expect(Object.values(now).join('')).not.toContain('第三条')
    const saved = await files(join(dir, r?.backup as string))
    expect(saved).toEqual(old)
    expect(await ensureTimeline(dir)).toBeUndefined()
    expect(await snapshot()).toBe(before)
  })

  it('discussion_get、task_get 等工具的输出与迁移前逐字相同', async () => {
    await seed()
    const before = await toolOutputs()
    expect(before.join()).toContain('第三条')
    expect(before.join()).toContain('留言二')
    await ensureTimeline(dir)
    expect(await toolOutputs()).toEqual(before)
  })

  it('选择题与答复成为 question / answer，答复指向题目；其余讨论记录与事件合成一条', async () => {
    await seed()
    await ensureTimeline(dir)
    closeTimeline(dir)
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dir, 'timeline.db'))
    const rows = db.prepare("SELECT e.seq, e.kind, e.reply_to, o.no FROM entries e JOIN entry_objects o ON o.seq = e.seq WHERE o.object = 'D-1' AND o.no <= 2 ORDER BY o.no").all()
    db.close()
    expect(rows).toMatchObject([{ kind: 'question', no: 1 }, { kind: 'answer', no: 2, reply_to: (rows[0] as { seq: number }).seq }])
    expect(timelineOf(dir)?.search('不是条目')).toHaveLength(1)
  })

  it('迁移后导出与原文件逐字相同；导出包含迁移之后的新消息，之后仍可再次迁移', async () => {
    await seed()
    const old = await files()
    const loose = (await ensureTimeline(dir))?.looseEntries
    const out = join(root, 'out')
    await exportTimeline(dir, out)
    expect(await files(out)).toEqual(old)
    const { board, events } = open()
    await board.replyDiscussion('D-2', 'user', '迁移后的新回复')
    await board.addComment('TK-1', 'user', '迁移后的留言', {})
    await events.append({ actor: 'user', kind: 'user_input', text: '迁移后的消息' })
    // 主入口发到讨论、任务里的话只有一条事件，同时是那里的记录
    await board.replyDiscussion('D-2', 'user', '主入口发到讨论的', undefined, { input: { text: '主入口发到讨论的' } })
    await board.addComment('TK-1', 'user', '主入口发到任务的', { input: { text: '主入口发到任务的' } })
    const before = await snapshot()
    await exportTimeline(dir)
    expect(existsSync(join(dir, 'timeline.db'))).toBe(false)
    const text = Object.values(await files()).join('')
    for (const t of ['迁移后的新回复', '迁移后的留言', '迁移后的消息']) expect(text).toContain(t)
    expect(await snapshot()).toBe(before)
    expect((await ensureTimeline(dir))?.looseEntries).toBe(loose)
    const direct = (await events.list()).filter((e) => e.entryNo !== undefined)
    expect(direct.map((e) => [e.text, timelineOf(dir)?.objectsOf(e.seq).map((o) => [o.object, o.no])])).toEqual([['主入口发到讨论的', [['D-2', direct[0]?.entryNo]]], ['主入口发到任务的', [['TK-1', direct[1]?.entryNo]]]])
    expect(await snapshot()).toBe(before)
  })

  it('同一分钟里条数对不上时不猜，记录单独成条并给新编号；跨一分钟的一对一能对上', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-01T10:00:30Z') })
    const { board, events } = open()
    await board.createDiscussion({ title: 'A', body: '主题', createdBy: 'user', needsUser: false })
    await board.replyDiscussion('D-1', 'user', '甲')
    await board.replyDiscussion('D-1', 'user', '乙')
    vi.useRealTimers()
    const f = join(dir, 'events.jsonl')
    const lines = (await readFile(f, 'utf8')).trimEnd().split('\n')
    await writeFile(f, `${lines.slice(0, -1).join('\n')}\n`)
    expect((await ensureTimeline(dir))?.looseEntries).toBe(2)
    expect((await events.list()).map((e) => e.text).filter((t) => t.startsWith('回复'))).toHaveLength(1)

    const b = join(root, 'b')
    const two = open(b)
    await two.board.createDiscussion({ title: 'A', body: '主题', createdBy: 'user', needsUser: false })
    await two.board.replyDiscussion('D-1', 'user', '甲')
    const g = join(b, 'events.jsonl')
    const at = Date.parse('2026-03-01T10:01:00.500Z')
    const file = join(b, 'discussions', (await readdir(join(b, 'discussions')))[0] as string)
    await writeFile(file, (await readFile(file, 'utf8')).replace(/^### .* · user$/m, `### ${formatMinute(new Date(at - 60_000))} · user`))
    await writeFile(g, (await readFile(g, 'utf8')).trimEnd().split('\n').map((l) => JSON.stringify({ ...(JSON.parse(l) as object), ts: new Date(at).toISOString() })).join('\n') + '\n')
    expect((await ensureTimeline(b))?.looseEntries).toBe(0)
    closeTimeline(b)
  })

  it('损坏的行原样保留并写回；缺编号、重复编号的事件另给新编号', async () => {
    const lines = ['{"seq":1,"ts":"t","actor":"a","kind":"error","text":"一"}', '{坏的行', '{"ts":"t","actor":"a","kind":"error","text":"缺编号"}', '{"seq":1,"ts":"t","actor":"a","kind":"error","text":"重复"}', '{"seq":5,"ts":"t","actor":"a","kind":"error","text":"五"}']
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'events.jsonl'), `${lines.join('\n')}\n`)
    const notes = await openTimeline(dir)
    expect(notes.filter((n) => n.problem).map((n) => n.text).join()).toContain('1 行无法解析')
    expect((await new EventLog(dir).list()).map((e) => [e.seq, e.text])).toEqual([[1, '一'], [5, '五'], [6, '缺编号'], [7, '重复']])
    await exportTimeline(dir)
    expect((await readFile(join(dir, 'events.jsonl'), 'utf8')).split('\n')[1]).toBe('{坏的行')
  })

  it('空项目也能启用', async () => {
    await mkdir(dir, { recursive: true })
    expect(await ensureTimeline(dir)).toMatchObject({ events: 0, entries: 0, comments: 0 })
    await new EventLog(dir).append({ actor: 'user', kind: 'user_input', text: 'x' })
    expect(await new EventLog(dir).list()).toHaveLength(1)
  })
})

describe('中断与失败', () => {
  const stop = (at: string) => (name: string): void => {
    if (name === at) throw new Error(`中断于 ${at}`)
  }

  it.each(['backup', 'write', 'verify', 'enable'])('%s 时中断：旧文件一字未动，下次重来成功', async (at) => {
    await seed()
    const before = await snapshot()
    const old = await files()
    await expect(ensureTimeline(dir, { step: stop(at) })).rejects.toThrow('中断于')
    expect(await files()).toEqual(old)
    expect(existsSync(join(dir, 'timeline.db'))).toBe(false)
    // 真的被强制结束时，临时文件会留在原地
    await writeFile(join(dir, 'timeline.db.migrating'), '写了一半')
    await mkdir(join(dir, 'timeline-backup', 'x.partial'), { recursive: true })
    await ensureTimeline(dir)
    expect(await snapshot()).toBe(before)
    expect((await readdir(join(dir, 'timeline-backup'))).filter((n) => n.endsWith('.partial'))).toEqual([])
  })

  it.each(['cleanup', 'cleanup-files', 'cleanup-tasks', 'cleanup-events'])('%s 时中断：已经启用，内容完整；下次打开接着整理完', async (at) => {
    await seed()
    const before = await snapshot()
    await expect(ensureTimeline(dir, { step: stop(at) })).rejects.toThrow('中断于')
    closeTimeline(dir)
    expect(await snapshot()).toBe(before)
    await ensureTimeline(dir)
    expect(await snapshot()).toBe(before)
    expect((await files())['events.jsonl']).toBeUndefined()
  })

  it.each(['export-tasks', 'export-events', 'export-switch'])('改回旧格式时在 %s 中断：仍用数据库，内容完整', async (at) => {
    await seed()
    await ensureTimeline(dir)
    await open().board.addComment('TK-1', 'user', '新留言', {})
    const before = await snapshot()
    await expect(exportTimeline(dir, undefined, stop(at))).rejects.toThrow('中断于')
    closeTimeline(dir)
    expect(await snapshot()).toBe(before)
    await ensureTimeline(dir)
    expect(await snapshot()).toBe(before)
    await exportTimeline(dir)
    expect(await snapshot()).toBe(before)
  })

  it('核对不一致、磁盘写满：不启用，继续用原文件并说明原因', async () => {
    await seed()
    const before = await snapshot()
    const tamper = async (name: string): Promise<void> => {
      if (name !== 'verify') return
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(dir, 'timeline.db.migrating'))
      db.exec("UPDATE entries SET body = body || '改' WHERE seq = 1")
      db.close()
    }
    await expect(ensureTimeline(dir, { step: tamper })).rejects.toThrow('事件 #1 与原文件不一致')
    const full = vi.spyOn(TimelineDb.prototype, 'insertEntry').mockImplementation(() => {
      throw new Error('database or disk is full')
    })
    const notes = await openTimeline(dir)
    full.mockRestore()
    expect(notes).toEqual([{ problem: true, text: expect.stringContaining('disk is full') as string }])
    expect(await snapshot()).toBe(before)
  })

  it('已启用的数据库损坏或不见了：明确报错，不当成空白历史，文件不动', async () => {
    await seed()
    await ensureTimeline(dir)
    closeTimeline(dir)
    const db = join(dir, 'timeline.db')
    const good = join(root, 'good.db')
    await cp(db, good)
    await writeFile(db, '不是数据库'.repeat(500))
    await expect(openTimeline(dir)).rejects.toThrow(/打不开.*timeline-backup/)
    await expect(new EventLog(dir).append({ actor: 'a', kind: 'error', text: 'x' })).rejects.toThrow('打不开')
    expect(await readFile(db, 'utf8')).toBe('不是数据库'.repeat(500))
    await rm(db)
    await expect(openTimeline(dir)).rejects.toThrow('不见了')
    expect(existsSync(db)).toBe(false)
    await cp(good, db)
    expect(await new EventLog(dir).list()).not.toHaveLength(0)
  })

  it('更新版本写的数据库不打开', async () => {
    await mkdir(dir, { recursive: true })
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dir, 'timeline.db'))
    db.exec('PRAGMA user_version = 99')
    db.close()
    await expect(openTimeline(dir)).rejects.toThrow('更新版本的 Flagship')
  })

  it('旧版又写过事件文件时提示，不删除', async () => {
    await seed()
    await ensureTimeline(dir)
    await writeFile(join(dir, 'events.jsonl'), '{"seq":1}\n')
    expect((await openTimeline(dir)).map((n) => n.text).join()).toContain('旧版 Flagship')
    expect(existsSync(join(dir, 'events.jsonl'))).toBe(true)
  })
})

describe('看板文件与数据库一起写', () => {
  it('提交之后、写文件之前退出：下次打开补写文件', async () => {
    await seed()
    await ensureTimeline(dir)
    const name = (await readdir(join(dir, 'tasks')))[0] as string
    const text = (await readFile(join(dir, 'tasks', name), 'utf8')).replace('status: "todo"', 'status: "cancelled"').replace('status: todo', 'status: cancelled')
    timelineOf(dir)?.commit([{ event: { actor: 'a', kind: 'task_updated', ref: 'TK-1', text: '取消' } }], { path: join('tasks', name), content: text })
    closeTimeline(dir)
    const { board, events } = open()
    expect((await events.list()).at(-1)?.text).toBe('取消')
    expect((await board.getTask('TK-1')).status).toBe('cancelled')
    expect(timelineOf(dir)?.pendingFiles()).toEqual([])
  })

  it('写文件失败：数据库里的记录一并撤销，不发事件', async () => {
    await seed()
    await ensureTimeline(dir)
    const { events } = open()
    const before = await snapshot()
    const seen: number[] = []
    events.on('event', (e) => seen.push(e.seq))
    await mkdir(join(dir, 'blocked', 'x'), { recursive: true })
    await expect(events.commit([{ event: { actor: 'a', kind: 'error', text: '不该留下' } }], { path: join(dir, 'blocked'), content: 'x' })).rejects.toThrow()
    expect(await snapshot()).toBe(before)
    expect(seen).toEqual([])
    const e = await events.append({ actor: 'a', kind: 'error', text: '下一条' })
    expect((await events.list()).at(-1)).toEqual(e)
  })

  it('迁移期间写入的事件不丢、不另起旧文件', async () => {
    await seed()
    const n = (await new EventLog(dir).list()).length
    let late: Promise<FlagshipEvent> | undefined
    await ensureTimeline(dir, {
      step: (name) => {
        if (name === 'write') late = new EventLog(dir).append({ actor: 'a', kind: 'error', text: '迁移期间' })
      }
    })
    await late
    expect(await new EventLog(dir).list()).toHaveLength(n + 1)
    expect(existsSync(join(dir, 'events.jsonl'))).toBe(false)
  })
})
