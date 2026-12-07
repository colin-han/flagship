import { describe, expect, it } from 'vitest'
import type { SessionConfig, SessionRuntime } from '../../src/shared/types'
import { humanizeNames } from '../../src/shared/humanizeNames'
import { buildNameBook, displayNameMap as dnm, labelOf, searchKeysOf } from '../../src/renderer/workerNames'
import { executorOf } from '../../src/renderer/taskRowLogic'
import { filterCandidates, toCandidates } from '../../src/renderer/mentionLogic'
import { parseMentionTargets } from '../../src/shared/mentions'

const cfg = (role: string, workerId: number | undefined, displayName?: string): SessionConfig =>
  ({ role, model: 'sonnet', cwd: 'repo', modelProvider: 'claude-official', ...(workerId !== undefined ? { workerId } : {}), ...(displayName ? { displayName } : {}) }) as SessionConfig
const sessions = [cfg('architect', 0, 'Architect'), cfg('worker-1', 1, 'W-H-1'), cfg('w-3', 3, '界面小组'), cfg('triage', undefined)]
const names = Object.fromEntries(sessions.map((s) => [s.role, `p-${s.role}`]))
const book = buildNameBook(sessions, names)

describe('名字表', () => {
  it('带编号的会话：显示名为主文本、W-n 为弱标签；会话名与角色名都能查到', () => {
    expect(labelOf('p-w-3', book)).toEqual({ text: '界面小组', ref: 'W-3', full: 'W-3（界面小组）' })
    expect(labelOf('worker-1', book).text).toBe('W-H-1')
    expect(labelOf('p-architect', book).ref).toBe('W-0')
  })

  it('没有显示名时回退 W-n；非会话名（用户 / 系统 / triage）原样返回', () => {
    const b = buildNameBook([cfg('w-9', 9)], { 'w-9': 'p-w-9' })
    expect(labelOf('p-w-9', b)).toEqual({ text: 'W-9', ref: undefined, full: 'W-9' })
    expect(labelOf('user', book)).toEqual({ text: 'user', full: 'user' })
    expect(labelOf('p-triage', book).text).toBe('p-triage')
  })

  it('改名后立即更新（名字表按配置重建）', () => {
    const b = buildNameBook([cfg('w-3', 3, '新名字')], { 'w-3': 'p-w-3' })
    expect(labelOf('p-w-3', b).text).toBe('新名字')
  })

  it('负责人：有名字表时显示显示名与 W-n，没有则保持短名', () => {
    expect(executorOf({ assignee: 'p-w-3' }, book)).toEqual({ text: '界面小组', ref: 'W-3', title: '负责人 W-3（界面小组）' })
    expect(executorOf({ assignee: 'flagship-worker-ui' })).toEqual({ text: 'worker-ui', title: '负责人 flagship-worker-ui' })
  })
})

describe('@ 候选按 W-n / 显示名搜索', () => {
  const runtimes = sessions.map((s) => ({ role: s.role, name: names[s.role], status: 'idle' }) as SessionRuntime)
  const all = toCandidates(runtimes, {}, [], [], {}, sessions)
  const roles = (q: string): string[] => filterCandidates(all, q).map((c) => c.role)

  it('候选带显示名与 W-n；插入仍用内部角色名', () => {
    const c = all.find((x) => x.role === 'w-3')
    expect(c).toMatchObject({ display: '界面小组', ref: 'W-3' })
  })

  it('W-3 / 界面 / h-1 都能搜到对应会话', () => {
    expect(roles('w-3')).toContain('w-3')
    expect(roles('界面')).toEqual(['w-3'])
    expect(roles('w-h-1')).toEqual(['worker-1'])
  })

  it('searchKeysOf 不带编号的为空', () => {
    expect(searchKeysOf(cfg('triage', undefined))).toEqual([])
  })
})

describe('主入口识别 @W-n', () => {
  const ctx = { sessions }
  it('@W-1 解析为旧 worker-1 的会话；@W-3 也能命中 w-3', () => {
    expect(parseMentionTargets('请 @W-1 看下', names, ctx).recipients).toEqual(['p-worker-1'])
    expect(parseMentionTargets('@W-3 你好', names, ctx).recipients).toEqual(['p-w-3'])
  })

  it('原有的角色名写法不变；不存在的编号被忽略', () => {
    expect(parseMentionTargets('@worker-1 @w-3', names, ctx).recipients).toEqual(['p-worker-1', 'p-w-3'])
    expect(parseMentionTargets('@W-99', names, ctx).recipients).toEqual([])
  })
})

describe('humanizeNames：系统文案里的会话名 / 编号 → 当前显示名（TK-446）', () => {
  const display = (id: string): string | undefined => ({ 'W-1': 'W-H-1', 'W-3': '界面小组', 'W-0': 'Architect' })[id]
  it('派单记录里的会话名、内部角色名、W-n 都显示为显示名', () => {
    expect(humanizeNames('派单 TK-1 → p-w-3', dnm(book), display)).toBe('派单 TK-1 → 界面小组')
    expect(humanizeNames('收回派单 TK-2（worker-1）：超时', dnm(book), display)).toBe('收回派单 TK-2（W-H-1）：超时')
    expect(humanizeNames('W-3 显示名：旧 → 新；W-0 已醒', dnm(book), display)).toBe('界面小组 显示名：旧 → 新；Architect 已醒')
  })
  it('改名后历史文案按当前显示名渲染', () => {
    const b = buildNameBook([cfg('w-3', 3, '新名字')], { 'w-3': 'p-w-3' })
    expect(humanizeNames('派单 TK-1 → p-w-3', dnm(b), () => undefined)).toBe('派单 TK-1 → 新名字')
  })
  it('不误伤：@ 提及、更长的名字片段、角色名 architect、没有显示名的会话、不认识的编号', () => {
    expect(humanizeNames('@W-3 你好', dnm(book), display)).toBe('@W-3 你好')
    expect(humanizeNames('p-w-33 与 xp-w-3', dnm(book), display)).toBe('p-w-33 与 xp-w-3')
    expect(humanizeNames('architect 和 W-99', dnm(book), display)).toBe('architect 和 W-99')
    const b = buildNameBook([cfg('w-9', 9)], { 'w-9': 'p-w-9' })
    expect(humanizeNames('派单 → p-w-9', dnm(b), () => undefined)).toBe('派单 → p-w-9')
  })
})
