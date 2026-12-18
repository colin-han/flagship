import { describe, expect, it } from 'vitest'
import type { Discussion, Phase, Scheduler, SessionRuntime, Task } from '@shared/types'
import type { MonitorView } from '@shared/monitor'
import { applyMention, decorateMentions, fileCandidates, mentionToken, serializeMentions, tokenBeforeCaret, tokenTable, removeMention, filterCandidates, mentionTrigger, toCandidates, type MentionCandidate } from '../../src/renderer/mentionLogic'

const c = (role: string): MentionCandidate => ({ kind: 'session', role, name: `p-${role}`, status: 'idle' })

describe('mentionTrigger', () => {
  it('行首与空白后的 @ 触发，并带出查询串', () => {
    expect(mentionTrigger('@', 1)).toEqual({ start: 0, query: '' })
    expect(mentionTrigger('请 @wor', 6)).toEqual({ start: 2, query: 'wor' })
    expect(mentionTrigger('a\n@arch', 8)).toEqual({ start: 2, query: 'arch' })
  })
  it('邮箱样式 a@b 不触发', () => {
    expect(mentionTrigger('a@b', 3)).toBeNull()
  })
  it('光标不在 @查询 内、或已输入空格后不触发', () => {
    expect(mentionTrigger('@worker-1 hi', 12)).toBeNull()
    expect(mentionTrigger('hello', 5)).toBeNull()
  })
  it('只看光标之前的文本', () => {
    expect(mentionTrigger('@wor ker', 4)).toEqual({ start: 0, query: 'wor' })
  })
})

describe('filterCandidates', () => {
  const all = [c('triage'), c('architect'), c('worker-1'), c('reviewer'), c('worker-2')]
  it('空查询：worker 组在前、infra 组在后，组内保持原顺序', () => {
    expect(filterCandidates(all, '').map((x) => x.role)).toEqual(['architect', 'worker-1', 'worker-2', 'triage', 'reviewer'])
  })
  it('同组内前缀匹配先于子串匹配；infra 始终在 worker 之后', () => {
    expect(filterCandidates([c('my-w'), c('wx'), c('reviewer')], 'w').map((x) => x.role)).toEqual(['wx', 'my-w', 'reviewer'])
    expect(filterCandidates(all, 'r').map((x) => x.role)).toEqual(['architect', 'worker-1', 'worker-2', 'reviewer', 'triage'])
  })
  it('无匹配返回空', () => {
    expect(filterCandidates(all, 'zzz')).toEqual([])
  })
})

describe('applyMention', () => {
  it('替换 @查询 为 @角色名 加空格，光标落在其后', () => {
    const t = mentionTrigger('请 @wor 帮忙', 6)
    if (!t) throw new Error('应触发')
    expect(applyMention('请 @wor 帮忙', 6, t, 'worker-2')).toEqual({ text: '请 @worker-2  帮忙', caret: 12 })
  })
})

describe('toCandidates 三组（TK-149）', () => {
  const sess = (role: string): SessionRuntime => ({ role, name: `p-${role}`, status: 'idle' }) as SessionRuntime
  const monitor = (name: string, archived = false): MonitorView => ({ name, sessionName: `p-${name}`, config: { archived } }) as unknown as MonitorView
  const sched = (id: string, name: string, archived = false): Scheduler => ({ id, name, archived }) as Scheduler

  it('会话组不含 Monitor 的会话；Monitor / Scheduler 组列名字，已归档的不列', () => {
    const list = toCandidates([sess('architect'), sess('hw'), sess('worker-1')], {}, [monitor('hw'), monitor('old', true)], [sched('S-1', 'daily'), sched('S-2', 'gone', true)])
    expect(list.map((x) => `${x.kind}:${x.role}`)).toEqual(['session:architect', 'session:worker-1', 'monitor:hw', 'scheduler:daily'])
  })
  it('过滤后仍按 会话 → Monitor → Scheduler 排序', () => {
    const list = toCandidates([sess('daily-x'), sess('hw')], {}, [monitor('hw')], [sched('S-1', 'daily')])
    expect(filterCandidates(list, 'd').map((x) => `${x.kind}:${x.role}`)).toEqual(['session:daily-x', 'scheduler:daily'])
  })
})

describe('@ 大小写不敏感（TK-230）', () => {
  it('大写字母也触发并带出查询串', () => {
    expect(mentionTrigger('请 @Arch', 8)).toEqual({ start: 2, query: 'Arch' })
    expect(mentionTrigger('@TK-22', 6)).toEqual({ start: 0, query: 'TK-22' })
  })
  it('查询串转小写后匹配角色 / 编号', () => {
    expect(filterCandidates([c('architect')], 'ARCH').map((x) => x.role)).toEqual(['architect'])
    const objs = toCandidates([], {}, [], [], { tasks: [task('TK-227', 'in_progress', 'x')] })
    expect(filterCandidates(objs, 'tk-2').map((x) => x.role)).toEqual(['TK-227'])
    expect(filterCandidates(objs, 'TK-2').map((x) => x.role)).toEqual(['TK-227'])
  })
  it('能触发中文标题查询', () => {
    expect(mentionTrigger('@发布', 3)).toEqual({ start: 0, query: '发布' })
  })
})

const disc = (id: string, status: Discussion['status'], title = id): Discussion => ({ id, title, status, createdBy: 'a', subscribers: [], linkedDocs: [], createdAt: '', updatedAt: '', body: '' })
const task = (id: string, status: Task['status'], title: string): Task => ({ id, title, status, priority: 'P1', createdBy: 'a' }) as Task
const phase = (id: string, status: Phase['status'], order: number, title = id): Phase => ({ id, title, status, order }) as Phase

describe('对象候选（讨论 / 任务 / 阶段，TK-230）', () => {
  const objs = {
    discussions: [disc('D-1', 'settled', '旧讨论'), disc('D-2', 'discussing', '发布流程'), disc('D-3', 'needs-user')],
    tasks: [task('TK-1', 'merged', '老任务'), task('TK-2', 'in_progress', '做发布'), task('TK-3', 'review', '审查中')],
    phases: [phase('P-1', 'done', 1), phase('P-2', 'active', 2, '稳定期')]
  }
  const all = toCandidates([], {}, [], [], objs)
  it('讨论：进行中在前（编号大的在前），已定论在后', () => {
    expect(all.filter((x) => x.kind === 'discussion').map((x) => x.role)).toEqual(['D-3', 'D-2', 'D-1'])
  })
  it('任务：未收尾在前；留言已关闭的灰显不可选并注明', () => {
    const ts = all.filter((x) => x.kind === 'task')
    expect(ts.map((x) => x.role)).toEqual(['TK-3', 'TK-2', 'TK-1'])
    expect(ts.find((x) => x.role === 'TK-3')).toMatchObject({ disabled: true })
    expect(ts.find((x) => x.role === 'TK-3')?.summary).toContain('留言已关闭')
    expect(ts.find((x) => x.role === 'TK-1')?.disabled).toBe(true)
    expect(ts.find((x) => x.role === 'TK-2')?.disabled).toBeUndefined()
  })
  it('阶段：进行中 / 未来期在前', () => {
    expect(all.filter((x) => x.kind === 'phase').map((x) => x.role)).toEqual(['P-2', 'P-1'])
  })
  it('按编号数字或标题模糊匹配；分组顺序 讨论 → 任务 → 阶段', () => {
    expect(filterCandidates(all, '发布').map((x) => x.role)).toEqual(['D-2', 'TK-2'])
    expect(filterCandidates(all, '2').map((x) => x.role)).toEqual(['D-2', 'TK-2', 'P-2'])
  })
  it('每组最多 8 个', () => {
    const many = toCandidates([], {}, [], [], { discussions: Array.from({ length: 12 }, (_, i) => disc(`D-${i + 1}`, 'discussing')) })
    expect(filterCandidates(many, '')).toHaveLength(8)
  })
  it('removeMention：删掉 @查询 与其后的一个空格', () => {
    expect(removeMention('请看 @D-3 谢谢', 7, { start: 3, query: 'D-3' })).toEqual({ text: '请看 谢谢', caret: 3 })
  })
})

describe('标签：插入 / 序列化 / 整体删除 / 时间线显示（TK-294）', () => {
  const sess = (role: string): SessionRuntime => ({ role, name: `p-${role}`, status: 'busy' }) as SessionRuntime
  const cfgs = [{ role: 'worker-1', workerId: 1, displayName: 'W-H-1' }, { role: 'worker-2', workerId: 2 }] as never
  const monitor = { name: 'm-1', sessionName: 'p-m-1', summary: '运行中', config: { monitorId: 1, displayName: '日志 (lupin)' } } as unknown as MonitorView
  const sched = { id: 'S-2', name: '每日合并', title: 't', cron: '0 9 * * *', task: { title: '合并 develop' } } as unknown as Scheduler
  const list = toCandidates([sess('worker-1'), sess('worker-2'), sess('triage'), sess('m-1')], { 'worker-1': 'H档' }, [monitor], [sched], {}, cfgs)

  it('候选带显示名 / 编号 / 描述；infra 会话没有编号', () => {
    const by = (r: string): MentionCandidate => list.find((x) => x.role === r) as MentionCandidate
    expect(by('worker-1')).toMatchObject({ display: 'W-H-1', ref: 'W-1', summary: 'H档 · 忙碌' })
    expect(by('m-1')).toMatchObject({ kind: 'monitor', display: '日志 (lupin)', ref: 'M-1', summary: '运行中' })
    expect(by('每日合并')).toMatchObject({ kind: 'scheduler', display: '每日合并', ref: 'S-2', summary: '每天 09:00 · 合并 develop' })
    expect(by('triage').ref).toBeUndefined()
    expect(by('triage').summary).toContain('分诊')
  })
  it('可按显示名 / 编号 / 描述搜索', () => {
    expect(filterCandidates(list, 'w-h').map((x) => x.role)).toContain('worker-1')
    expect(filterCandidates(list, 'm-1').map((x) => x.role)).toContain('m-1')
    expect(filterCandidates(list, 's-2').map((x) => x.role)).toEqual(['每日合并'])
    expect(filterCandidates(list, '合并').map((x) => x.role)).toEqual(['每日合并'])
  })
  it('标签文本：显示名 (编号)；没有显示名或没有编号时只写编号 / 角色名', () => {
    const by = (r: string): MentionCandidate => list.find((x) => x.role === r) as MentionCandidate
    expect(mentionToken(by('worker-1'))).toBe('@W-H-1 (W-1)')
    expect(mentionToken(by('worker-2'))).toBe('@W-2')
    expect(mentionToken(by('triage'))).toBe('@triage')
    expect(mentionToken(by('m-1'))).toBe('@日志 (lupin) (M-1)')
  })
  it('提交时标签序列化为 @编号；标签前须是行首或空白，后须是结尾 / 空白 / 标点', () => {
    const table = tokenTable(list)
    expect(serializeMentions('@W-H-1 (W-1) 帮忙看下 @日志 (lupin) (M-1)，谢谢\n@每日合并 (S-2)', table)).toBe('@W-1 帮忙看下 @M-1，谢谢\n@S-2')
    expect(serializeMentions('x@W-H-1 (W-1) 与 @W-H-1 (W-1)x 不替换', table)).toBe('x@W-H-1 (W-1) 与 @W-H-1 (W-1)x 不替换')
  })
  it('退格：光标紧跟标签时返回整个标签区间；标签后有空格时先不命中', () => {
    const tokens = [...tokenTable(list).keys()]
    const text = '请 @W-H-1 (W-1)'
    expect(tokenBeforeCaret(text, text.length, tokens)).toEqual({ start: 2, end: text.length })
    expect(tokenBeforeCaret(`${text} `, text.length + 1, tokens)).toBeNull()
    expect(tokenBeforeCaret('a@W-H-1 (W-1)', 13, tokens)).toBeNull()
  })
  it('时间线：@编号 显示成加粗的 @显示名 (编号)，查不到或无显示名的保持原样', () => {
    const d = (id: string): string | undefined => ({ 'W-1': 'W-H-1', 'M-1': '日志 (lupin)' })[id]
    expect(decorateMentions('@W-1 看下 @m-1，@W-9 @W-1x', d)).toBe('**@W-H-1 (W-1)** 看下 **@日志 \\(lupin\\) (M-1)**，@W-9 @W-1x')
  })
})

describe('fileCandidates：文件补全项区分类型（TK-37）', () => {
  const search = {
    files: [
      { path: 'docs/plan.md', kind: 'md' as const },
      { path: 'src/index.ts', kind: 'text' as const, discussion: { id: 'D-6', status: 'discussing' as const, title: 't' } }
    ],
    create: 'src/new.ts'
  }
  it('条目 summary 标出「文档 / 文本」；已绑定的带讨论号', () => {
    const list = fileCandidates(search)
    expect(list).toHaveLength(3)
    expect(list[0]?.summary).toBe('文档')
    expect(list[1]?.summary).toBe('文本 · D-6 · 讨论中')
  })
  it('新建项文案：md / html 是「新建文档」，其余路径是「新建文件」', () => {
    const list = fileCandidates(search)
    expect(list[2]?.display).toBe('新建文件 src/new.ts')
    const mdCreate = fileCandidates({ files: [], create: 'docs/new.md' })
    expect(mdCreate[0]?.display).toBe('新建文档 docs/new.md')
  })
  it('没有搜索结果时为空', () => {
    expect(fileCandidates(null)).toEqual([])
  })
})
