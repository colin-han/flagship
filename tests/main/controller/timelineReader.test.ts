import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readActors, readGroup, readPage, readSearch, readUnread, readUpdate, TimelinePreview } from '../../../src/main/controller/timelineReader'
import { relatedText } from '../../../src/main/mcp/relatedMessages'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { TimelineDb } from '../../../src/main/store/timeline/timelineDb'
import { panelEvents, type TimelineEntry, type TimelinePage } from '../../../src/shared/timeline'
import { enableTimeline } from '../../helpers/timelineBackend'

const ARCH = 'demo-architect'
let dir: string
let events: EventLog
let board: BoardStore
const db = (): TimelineDb => events.timeline() as TimelineDb
const say = async (text: string, extra: { inputSeq?: number } = {}): Promise<number> => (await events.append({ actor: ARCH, kind: 'message_to_user', text, ...extra })).seq
const ask = async (text: string): Promise<number> => (await events.append({ actor: 'user', kind: 'user_input', text })).seq
const mk = async (title: string): Promise<string> => (await board.createDiscussion({ title, body: '主题', createdBy: ARCH, needsUser: false })).id
const bodies = (p: { entries: TimelineEntry[] }): string[] => p.entries.filter((e) => e.message).map((e) => e.body ?? e.text)
const last = (): number => db().maxSeq()

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'reader-'))
  enableTimeline(dir)
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
})
afterEach(async () => {
  events.close()
  await rm(dir, { recursive: true, force: true })
})

describe('按段读取', () => {
  it('从最新的往前一段段读，不重复、不遗漏', async () => {
    for (let i = 1; i <= 25; i++) await say(`第 ${i} 条`)
    const seen: string[] = []
    let p: TimelinePage | undefined
    do {
      p = readPage(db(), { limit: 10, ...(p?.cursor ? { before: p.cursor } : {}) })
      seen.unshift(...bodies(p))
    } while (p.more)
    expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => `第 ${i + 1} 条`))
  })

  it('同一段对话里更早的消息一起给，不算进这一段', async () => {
    const u = await ask('很早的问题')
    for (let i = 0; i < 20; i++) await say(`别的 ${i}`)
    await say('答复', { inputSeq: u })
    const p = readPage(db(), { limit: 5 })
    expect(bodies(p)[0]).toBe('很早的问题')
    expect(p.entries).toHaveLength(6)
    expect(p.cursor?.seq).toBe(p.entries[1]?.seq)
  })

  it('从外面放进来的讨论文件：打开前先把里面的记录收进来，只收一次', async () => {
    const meta = ['id: D-9', 'title: 放进来的', 'status: discussing', `createdBy: ${ARCH}`, 'subscribers: []', 'linkedDocs: []', "createdAt: '2026-01-01T00:00:00.000Z'", "updatedAt: '2026-01-01T00:00:00.000Z'"]
    await mkdir(join(dir, 'discussions'), { recursive: true })
    await writeFile(join(dir, 'discussions', 'D-9-x.md'), `---\n${meta.join('\n')}\n---\n\n主题\n\n## 讨论记录\n\n### 2026-01-01 10:00 · ${ARCH}\n\n第一句\n\n### 2026-01-01 10:01 · user\n\n第二句\n`)
    const before = (await board.getDiscussion('D-9')).body
    await board.adoptRecords('D-9')
    await board.adoptRecords('D-9')
    await board.adoptRecords('D-404')
    expect(bodies(readPage(db(), { of: 'D-9', limit: 10 }))).toEqual(['第一句', '第二句'])
    expect((await board.getDiscussion('D-9')).body).toBe(before)
  })

  it('讨论里的回复只有一条，带正文、所在的组和总数', async () => {
    const d = await mk('一')
    await board.replyDiscussion(d, 'user', '在讨论里说的')
    await board.replyDiscussion(d, ARCH, '收到')
    const p = readPage(db(), { limit: 50 })
    expect(p.entries.filter((e) => e.message).map((e) => [e.actor, e.body, e.home])).toEqual([
      ['user', '在讨论里说的', d],
      [ARCH, '收到', d]
    ])
    expect(p.counts).toEqual({ [d]: 2 })
  })

  it('在讨论里说的话促成了别的讨论：仍在说的那组，另外带上它的标签', async () => {
    const d1 = await mk('一')
    await board.replyDiscussion(d1, 'user', '另开一个')
    const u = last()
    const d2 = (await board.createDiscussion({ title: '二', body: '主题', createdBy: ARCH, needsUser: false, inputSeq: u })).id
    const hit = readPage(db(), { limit: 50 }).entries.filter((e) => e.seq === u)
    expect(hit).toHaveLength(1)
    expect(hit[0]?.home).toBe(d1)
    expect(hit[0]?.objects?.map((o) => [o.object, o.role])).toEqual([[d1, 'posted'], [d2, 'origin']])
  })

  it('定位：读到那条为止；分组时读到它所在的组为止', async () => {
    const d = await mk('一')
    await board.replyDiscussion(d, 'user', '早')
    const seq = last()
    for (let i = 0; i < 30; i++) await say(`别的 ${i}`)
    await board.replyDiscussion(d, ARCH, '晚')
    for (let i = 0; i < 5; i++) await say(`再别的 ${i}`)
    const plain = readPage(db(), { limit: 3, until: { seq, grouped: false } })
    expect(plain.cursor?.seq).toBe(seq)
    const grouped = readPage(db(), { limit: 3, until: { seq, grouped: true } })
    expect(bodies(grouped).slice(0, 2)).toEqual(['早', '晚'])
    expect(grouped.entries).toHaveLength(7)
  })

  it('组里更早的单独读', async () => {
    const d = await mk('一')
    for (let i = 1; i <= 5; i++) await board.replyDiscussion(d, ARCH, `r${i}`)
    const all = readPage(db(), { of: d, limit: 50 }).entries.filter((e) => e.message)
    const r = readGroup(db(), {}, d, { ts: all[3]?.ts ?? '', seq: all[3]?.seq ?? 0 }, 2)
    expect(bodies(r)).toEqual(['r2', 'r3'])
    expect(r.counts).toEqual({ [d]: 5 })
  })
})

describe('详情', () => {
  it('讨论：自己的全部，加上关联任务的事件，不含任务的留言', async () => {
    const d = await mk('一')
    const t = (await board.createTask({ title: 'x', body: '', priority: 'P1', level: 3, createdBy: ARCH })).id
    await board.addComment(t, 'user', '任务里的留言')
    await board.replyDiscussion(d, 'user', '讨论里的')
    const p = readPage(db(), { of: d, eventsOf: [t], limit: 50 })
    expect(bodies(p)).toEqual(['讨论里的'])
    expect(p.entries.map((e) => e.kind)).toEqual(expect.arrayContaining(['discussion_created', 'task_created']))
    expect(bodies(readPage(db(), { of: t, limit: 50 }))).toEqual(['任务里的留言'])
  })
})

describe('新增的', () => {
  it('只给之后的；促成了新对象的旧消息也更新', async () => {
    const u = await ask('开个讨论')
    const after = last()
    const d = (await board.createDiscussion({ title: '一', body: '主题', createdBy: ARCH, needsUser: false, inputSeq: u })).id
    const r = readUpdate(db(), {}, after, [])
    expect(r.entries.find((e) => e.seq === u)?.objects).toEqual([{ object: d, role: 'origin' }])
    expect(readUpdate(db(), {}, r.upTo, []).entries).toEqual([])
  })

  it('符合筛选的才算', async () => {
    const after = last()
    await say('甲')
    await ask('乙')
    expect(bodies(readUpdate(db(), { where: { actors: ['user'] } }, after, []))).toEqual(['乙'])
  })
})

describe('筛选、搜索、未读', () => {
  it('按对象、发送者、类型筛选', async () => {
    const d = await mk('一')
    await board.replyDiscussion(d, 'user', '讨论里的')
    await say('别处')
    const kinds = (where: object): string[] => readPage(db(), { limit: 50, where }).entries.map((e) => e.kind)
    expect(kinds({ object: d })).toEqual(['discussion_created', 'discussion_replied'])
    expect(kinds({ actors: ['user'] })).toEqual(['discussion_replied'])
    expect(kinds({ kinds: ['message_to_user'] })).toEqual(['message_to_user'])
    expect(kinds({ kinds: ['message_to_user'], exceptKinds: ['discussion_created', 'message_to_user'] })).toEqual(['discussion_replied', 'message_to_user'])
  })

  it('搜正文和对象编号；一两个字也能搜；特殊字符不报错', async () => {
    const d = await mk('一')
    await board.replyDiscussion(d, 'user', '调整配色 100% "深色"')
    const a = last()
    const b = await say('配色已改')
    expect(readSearch(db(), {}, '配色')).toEqual([a, b])
    expect(readSearch(db(), {}, '调整配色')).toEqual([a])
    expect(readSearch(db(), {}, `${d.toLowerCase()} 配色`)).toEqual([a])
    expect(readSearch(db(), {}, '100% "深色"')).toEqual([a])
    expect(readSearch(db(), {}, '  ')).toEqual([])
  })

  it('未读只算别人发的', async () => {
    const seen = await ask('一')
    await ask('二')
    const first = await say('三')
    await say('四')
    const list = await events.list()
    expect(readUnread(list, seen)).toEqual({ count: 2, firstSeq: first })
    expect(readActors([...list, ...list.slice(0, 1)])).toEqual(['user', ARCH])
  })

  it('面板要用的事件：讨论状态、memory 变化、Roadmap 往来', async () => {
    await say('不相关')
    await events.append({ actor: 'user', kind: 'user_input', text: '看下路线图', targetRef: 'Roadmap' })
    await say('答复路线图')
    await say('之后的')
    await events.append({ actor: ARCH, kind: 'memory_updated', text: 'x' })
    expect(panelEvents(await events.list()).map((e) => e.text)).toEqual(['看下路线图', '答复路线图', 'x'])
  })
})

it('同一张表单只收一次答案', async () => {
  const form = `请选：\n\n<!-- flagship-form ${JSON.stringify({ questions: [{ id: 'q', prompt: '选哪个？', type: 'single', options: ['甲', '乙'] }] })} -->`
  const d = (await board.createDiscussion({ title: '选', body: '主题', createdBy: ARCH, needsUser: false })).id
  await board.replyDiscussion(d, ARCH, form, 'needs-user')
  const { assembleAnswer, questionComments } = await import('@flagship/board-core')
  const c = questionComments((await board.getDiscussion(d)).body)[0]
  if (!c) throw new Error('没有提问')
  const answer = assembleAnswer(c.key, c.questions, { q: { picked: [0], text: '' } }, '')
  await board.replyDiscussion(d, 'user', answer, undefined, { answerIfNeedsUser: true })
  await expect(board.replyDiscussion(d, 'user', answer, undefined, { answerIfNeedsUser: true })).rejects.toThrow('已经回答过')
  await board.replyDiscussion(d, 'user', '再补充一句')
})

it('促成讨论的对话全部列给 agent，不占其余消息的名额', async () => {
  const u = await ask('最初的需求')
  await events.append({ actor: ARCH, kind: 'scheduler_created', ref: 'S-1', text: '新建计划任务', inputSeq: u })
  for (let i = 1; i <= 25; i++) await events.append({ actor: 'user', kind: 'user_input', text: `第 ${i} 句` }, { objects: [{ object: 'S-1', role: 'posted' }] })
  const text = relatedText(events, 'S-1', (s) => s)
  expect(text).toContain('最初的需求')
  expect(text).toContain('第 25 句')
  expect(text).toContain('第 6 句')
  expect(text).not.toContain('第 5 句')
  expect(text).toContain('另有 5 条')
})

it('没有启用数据库的项目：从旧文件读，内容相同，文件变了重读', async () => {
  const old = await mkdtemp(join(tmpdir(), 'reader-old-'))
  const log = new EventLog(old)
  const b = new BoardStore(old, log)
  const d = await b.createDiscussion({ title: '一', body: '主题', createdBy: ARCH, needsUser: false })
  await b.replyDiscussion(d.id, 'user', '旧项目里说的')
  const preview = new TimelinePreview(old)
  expect(bodies(readPage(await preview.open(), { limit: 50 }))).toEqual(['旧项目里说的'])
  await b.replyDiscussion(d.id, ARCH, '又一条')
  expect(bodies(readPage(await preview.open(), { of: d.id, limit: 50 }))).toEqual(['旧项目里说的', '又一条'])
  preview.close()
  log.close()
})

it('提问新建的讨论：题目并进提问卡片，组里只算一条；没有卡片的照常算', async () => {
  const form = `选哪个\n\n<!-- flagship-form ${JSON.stringify({ questions: [{ id: 'q', prompt: '选哪个？', type: 'single', options: ['甲', '乙'] }] })} -->`
  const make = async (card: boolean): Promise<string> => {
    const d = (await board.createDiscussion({ title: '选', body: '主题', createdBy: ARCH, needsUser: true, questionEntry: form })).id
    if (card) await events.append({ actor: ARCH, kind: 'question_to_user', ref: d, text: '选' })
    return d
  }
  const [a, b] = [await make(true), await make(false)]
  const p = readPage(db(), { limit: 50 })
  expect(p.counts).toEqual({ [a]: 1, [b]: 1 })
  expect(p.entries.filter((e) => e.home === a).map((e) => [e.kind, e.inCard])).toEqual(expect.arrayContaining([['question_to_user', undefined], ['discussion_replied', true]]))
  expect(p.entries.filter((e) => e.home === b).map((e) => e.inCard)).toEqual([undefined])
})
