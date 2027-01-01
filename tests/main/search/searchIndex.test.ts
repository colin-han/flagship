import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Discussion, Phase, Scheduler, SessionConfig, SessionRuntime, Task } from '../../../src/shared/types'
import type { MonitorView } from '../../../src/shared/monitor'
import { ProjectSearchIndex, RECENT_FILE, type SearchSource } from '../../../src/main/search/searchIndex'
import { initialsOf, splitDiscussionBody, splitTaskBody } from '../../../src/main/search/searchDocs'

const T0 = '2026-11-20T08:00:00.000Z'

const mkTask = (n: number, title: string, p: Partial<Task> = {}): Task =>
  ({ id: `TK-${n}`, title, status: 'todo', priority: 'P1', createdBy: 'architect', createdAt: T0, updatedAt: T0, body: '## 背景\n\n正文', ...p }) as Task

const sessionsCfg: SessionConfig[] = [
  { role: 'triage', model: 'm', cwd: 'repo', modelProvider: 'x' } as SessionConfig,
  { role: 'architect', model: 'm', cwd: 'repo', modelProvider: 'x', workerId: 0, displayName: '架构师' } as SessionConfig,
  { role: 'worker-1', model: 'm', cwd: 'repo', modelProvider: 'x', workerId: 1, displayName: 'W-H-1' } as SessionConfig,
  { role: 'mon-ci', model: 'm', cwd: 'repo', modelProvider: 'x', kind: 'monitor' } as SessionConfig
]

let dir: string
let tasks: Task[]
let listCalls: number
let fire: () => void

function source(): SearchSource {
  return {
    dir,
    cfg: { sessions: sessionsCfg },
    sessionNames: { triage: 'p-triage', architect: 'p-architect', 'worker-1': 'p-worker-1', 'mon-ci': 'p-mon-ci' },
    listTasks: () => {
      listCalls++
      return Promise.resolve(tasks)
    },
    listDiscussions: () => Promise.resolve([{ id: 'D-2', title: '搜索交互讨论', status: 'settled', createdBy: 'architect', createdAt: T0, updatedAt: T0, body: '问题\n\n## 讨论记录\n\n### 2026-11-21 10:00 · 用户\n\n用 ⌘P' } as Discussion, { id: 'D-3', title: '总体设计', status: 'settled', createdBy: 'architect', createdAt: T0, updatedAt: T0, repoPath: 'design/overview.md', body: '文档里讲了缓存失效策略' } as Discussion]),
    listPhases: () => Promise.resolve([{ id: 'P-1', title: '体验打磨', status: 'active', order: 1, createdAt: T0, updatedAt: T0, goal: '目标' } as Phase]),
    listSchedulers: () => Promise.resolve([{ id: 'S-1', name: '每日巡检', title: '巡检任务', enabled: true, createdBy: 'u', createdAt: T0, updatedAt: T0, cron: '0 9 * * *', task: { title: '巡检', priority: 'P1' }, skipIfOpen: true, body: '检查日志\n\n## 运行记录\n\n- 旧记录' } as Scheduler]),
    listMonitors: () => Promise.resolve([{ name: 'mon-ci', label: 'M-1（CI 监视）', sessionName: 'p-mon-ci', config: { monitorId: 1, displayName: 'CI 监视', updatedAt: T0 }, status: 'running', summary: '运行中' } as unknown as MonitorView]),
    monitorInstructions: () => Promise.resolve('构建失败时通知 architect'),
    sessions: () => [{ name: 'p-worker-1', role: 'worker-1', model: 'opus', cwd: '/x', status: 'busy' } as SessionRuntime],
    waitInputs: () => ({ now: Date.parse(T0), project: 'p', resources: null }),
    onChange: (fn) => {
      fire = fn
    }
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'search-index-'))
  tasks = [mkTask(1, '全局搜索浮层', { assignee: 'p-worker-1', status: 'in_progress' }), mkTask(2, '关闭窗口后台运行', { status: 'merged' })]
  listCalls = 0
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('正文拆分', () => {
  it('任务：进展记录拆成条目，标注日期', () => {
    const { content, history } = splitTaskBody('## 背景\n\n内容\n\n## 进展记录\n\n- 2026-11-25 10:00 · W-1：第一条\n  续行\n- 2026-11-26 11:00 · app：第二条\n')
    expect(content).toBe('## 背景\n\n内容')
    expect(history).toEqual([
      { label: '进展记录 · 11-25', text: '2026-11-25 10:00 · W-1：第一条\n  续行' },
      { label: '进展记录 · 11-26', text: '2026-11-26 11:00 · app：第二条' }
    ])
  })
  it('话题：讨论记录拆成回复', () => {
    const { content, history } = splitDiscussionBody('问题陈述\n\n## 讨论记录\n\n### 2026-11-21 10:00 · 用户\n\n回答一\n\n### 2026-11-22 09:00 · architect\n\n回答二')
    expect(content).toBe('问题陈述')
    expect(history.map((h) => h.label)).toEqual(['话题回复 · 11-21', '话题回复 · 11-22'])
  })
  it('拼音首字母', () => {
    expect(initialsOf('关闭窗口')).toBe('gbck')
    expect(initialsOf('W-H-1 搜索')).toBe('w-h-1 ss')
  })
})

describe('ProjectSearchIndex', () => {
  it('覆盖全部七类对象，agent 不含 Monitor 会话，动作与 ref 正确', async () => {
    const idx = new ProjectSearchIndex(source())
    const docs = await idx.allDocs()
    expect(docs.map((d) => `${d.kind}:${d.label}`).sort()).toEqual(
      ['agent:W-0', 'agent:W-1', 'agent:triage', 'discussion:D-2', 'discussion:D-3', 'doc:D-3', 'monitor:M-1', 'phase:P-1', 'scheduler:S-1', 'task:TK-1', 'task:TK-2'].sort()
    )
    const w1 = docs.find((d) => d.label === 'W-1')
    expect(w1?.actions.map((a) => [a.type, a.target])).toEqual([
      ['terminal', 'p-worker-1'],
      ['detail', 'session:p-worker-1']
    ])
    expect(w1?.meta).toContain('状态：忙碌')
    const m1 = docs.find((d) => d.label === 'M-1')
    expect(m1?.actions.map((a) => a.target)).toEqual(['p-mon-ci', 'monitor:mon-ci'])
    expect(m1?.content).toContain('构建失败')
    const t1 = docs.find((d) => d.label === 'TK-1')
    expect(t1?.meta).toContain('负责人：W-1（W-H-1）')
    expect(docs.find((d) => d.label === 'TK-2')?.done).toBe(true)
    expect(docs.find((d) => d.label === 'S-1')?.content).not.toContain('旧记录')
    const bound = docs.find((d) => d.kind === 'doc')
    expect(bound?.actions.map((a) => a.target)).toEqual(['D-3'])
    expect((await idx.search('overview.md', 'doc')).groups[0].hits[0].doc.key).toBe('D-3')
    expect((await idx.search('缓存失效', 'doc')).groups[0].hits[0].doc.key).toBe('D-3')
  })

  it('文档缓存：没有事件时不重读看板，有事件后下次查询重建', async () => {
    const idx = new ProjectSearchIndex(source())
    await idx.search('搜索', 'all')
    await idx.search('窗口', 'all')
    expect(listCalls).toBe(1)
    tasks = [...tasks, mkTask(3, '新的搜索任务')]
    fire()
    const r = await idx.search('t3', 'all')
    expect(listCalls).toBe(2)
    expect(r.groups[0].hits[0].doc.key).toBe('TK-3')
  })

  it('最近访问：写入项目数据目录、跨实例共享、解析成命中项', async () => {
    const a = new ProjectSearchIndex(source())
    await a.recordRecent('TK-2')
    await a.recordRecent('term:p-worker-1')
    await a.recordRecent('TK-404')
    const saved = JSON.parse(await readFile(join(dir, RECENT_FILE), 'utf8')) as Array<{ ref: string }>
    expect(saved.map((e) => e.ref)).toEqual(['TK-404', 'term:p-worker-1', 'TK-2'])
    const b = new ProjectSearchIndex(source())
    expect((await b.recentHits()).map((h) => h.doc.label)).toEqual(['W-1', 'TK-2'])
  })

  it('最近访问文件损坏时按空处理', async () => {
    await writeFile(join(dir, RECENT_FILE), '{坏的')
    expect(await new ProjectSearchIndex(source()).recentHits()).toEqual([])
  })

  it('300+ 任务的查询在 50ms 内', async () => {
    tasks = Array.from({ length: 350 }, (_, i) =>
      mkTask(i + 1, `任务标题 ${i + 1} 关于窗口与搜索的改动`, { body: `## 背景\n\n${'这是一段较长的正文内容。'.repeat(40)}\n\n## 进展记录\n\n${Array.from({ length: 10 }, (_, j) => `- 2026-11-2${j % 10} 10:00 · W-1：进展 ${j}`).join('\n')}` })
    )
    const idx = new ProjectSearchIndex(source())
    await idx.allDocs() // 首次构建（含拼音首字母）不计入
    const queries = ['搜索', 'rwbt', '进展 9', 't12', '不存在的词', 'w:架构']
    const start = performance.now()
    for (const q of queries) await idx.search(q, 'all')
    expect((performance.now() - start) / queries.length).toBeLessThan(50)
  })
})
