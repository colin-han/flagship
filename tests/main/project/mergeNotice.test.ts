import { describe, expect, it } from 'vitest'
import type { Task } from '../../../src/shared/types'
import { manualClock } from '../../helpers/clock'
import { CHECK_OUTPUT_TAIL, DEFER_CHECK_MS, DIRTY_ALERT_MS, MergeDeferTracker, dirtyAlertMessage, notifyMergeEvent, mergeRequestMessage, mergeResultMessage, resumeMergeMessage } from '../../../src/main/project/mergeNotice'

const task = (o: Partial<Task> = {}): Task => ({ id: 'TK-7', title: '做按钮', status: 'review', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', ...o }) as Task

describe('合并通知文案（TK-422）', () => {
  it('合并请求：任务号、标题、分支、负责人', () => {
    expect(mergeRequestMessage(task({ branch: 'task/TK-7-x' }), 'W-2（W-M-1）')).toBe('[flagship-event] 合并请求 TK-7《做按钮》，分支 task/TK-7-x，负责人 W-2（W-M-1）')
  })
  it('已合并：带提交与 reviewer 意见', () => {
    const m = mergeResultMessage(task({ status: 'merged', mergeCommit: 'abcdef1234567', reviewNote: '注意命名' }))
    expect(m).toContain('TK-7《做按钮》 已合并（提交 abcdef1）')
    expect(m).toContain('注意命名')
  })
  it('被打回：原因、冲突文件、说明与 checkOutput 末尾（超长截断）', () => {
    const long = `${'x'.repeat(CHECK_OUTPUT_TAIL + 50)}LAST`
    const m = mergeResultMessage(task({ status: 'rejected', lastRejection: { reason: 'checks_failed', at: '', note: '测试失败', checkOutput: long }, conflicts: [] }))
    expect(m).toContain('合并被打回')
    expect(m).toContain('原因 checks_failed')
    expect(m).toContain('说明：测试失败')
    expect(m).toMatch(/checkOutput 末尾：…x+LAST/)
    expect(m.length).toBeLessThan(CHECK_OUTPUT_TAIL + 300)
    const c = mergeResultMessage(task({ status: 'rejected', lastRejection: { reason: 'conflict', at: '', conflicts: ['a.ts', 'b.ts'] } }))
    expect(c).toContain('冲突文件：a.ts, b.ts')
  })
})

describe('MergeDeferTracker：暂缓后锁释放自动通知 reviewer（TK-422）', () => {
  const setup = (opts: { status?: Task['status'] } = {}) => {
    const clock = manualClock(1_000_000)
    const files = new Set<string>()
    const state = { branch: 'develop', status: '', mergeHead: false, taskStatus: (opts.status ?? 'review') as Task['status'] | undefined, busy: undefined as string | undefined, checks: undefined as string | undefined }
    const reviewer: { key: string; text: string }[] = []
    const architect: { key: string; text: string }[] = []
    const tracker = new MergeDeferTracker({
      git: async (_cwd, args) => {
        const a = args.join(' ')
        if (a.includes('--git-common-dir')) return { code: 0, stdout: '/repo/.git\n', stderr: '' }
        if (a.includes('MERGE_HEAD')) return { code: 0, stdout: '/repo/.git/MERGE_HEAD\n', stderr: '' }
        if (a === 'branch --show-current') return { code: 0, stdout: `${state.branch}\n`, stderr: '' }
        if (a === 'status --porcelain') return { code: 0, stdout: state.status, stderr: '' }
        if (a === 'status --porcelain -z --untracked-files=all') return { code: 0, stdout: state.status.split('\n').filter(Boolean).join('\0') + (state.status ? '\0' : ''), stderr: '' }
        return { code: 1, stdout: '', stderr: 'unexpected' }
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      repo: () => ({ path: '/repo', mainBranch: 'develop' }),
      exists: async (p) => files.has(p) || (state.mergeHead && p === '/repo/.git/MERGE_HEAD'),
      taskStatus: async () => state.taskStatus,
      notifyReviewer: (key, text) => reviewer.push({ key, text }),
      notifyArchitect: (key, text) => architect.push({ key, text }),
      resourceBusy: () => state.busy,
      checksPending: async () => state.checks
    })
    return { clock, files, state, reviewer, architect, tracker }
  }
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }

  it('发布锁：锁在时不通知，锁文件消失后通知 reviewer 继续（走定时器，不靠真实耗时）', async () => {
    const s = setup()
    s.files.add('/repo/.git/flagship-release.lock')
    s.tracker.start()
    s.tracker.defer('TK-7', 'release_lock')
    s.clock.advance(DEFER_CHECK_MS)
    await flush()
    expect(s.reviewer).toEqual([])
    expect(s.tracker.pending).toEqual(['TK-7'])
    s.files.delete('/repo/.git/flagship-release.lock')
    s.clock.advance(DEFER_CHECK_MS)
    await flush()
    expect(s.reviewer).toHaveLength(1)
    expect(s.reviewer[0].text).toBe(resumeMergeMessage(['TK-7']))
    expect(s.tracker.pending).toEqual([])
    s.clock.advance(DEFER_CHECK_MS * 3)
    await flush()
    expect(s.reviewer).toHaveLength(1)
  })

  it('资源被独占（TK-492）：资源回到共享后通知 reviewer 继续', async () => {
    const s = setup()
    s.state.busy = '资源被独占至 08:00'
    s.tracker.start()
    s.tracker.defer('TK-7', 'resource', s.state.busy)
    s.clock.advance(DEFER_CHECK_MS)
    await flush()
    expect(s.reviewer).toEqual([])
    s.state.busy = undefined
    await s.tracker.tick()
    expect(s.reviewer).toEqual([{ key: expect.stringContaining('merge-resume:TK-7'), text: resumeMergeMessage(['TK-7']) }])
  })

  it('新项目的合并检查还没配置好（TK-723）：配置好后通知 reviewer 继续', async () => {
    const s = setup()
    s.state.checks = '合并检查还没配置好'
    s.tracker.defer('TK-7', 'checks', s.state.checks)
    await s.tracker.tick()
    expect(s.reviewer).toEqual([])
    s.state.checks = undefined
    await s.tracker.tick()
    expect(s.reviewer).toHaveLength(1)
  })

  it('文档锁：同样等锁文件消失；多个任务解除时合并成一条通知', async () => {
    const s = setup()
    s.files.add('/repo/.git/flagship-artifact.lock')
    s.tracker.defer('TK-7', 'artifact_lock')
    s.tracker.defer('TK-8', 'artifact_lock')
    await s.tracker.tick()
    expect(s.reviewer).toEqual([])
    s.files.clear()
    await s.tracker.tick()
    expect(s.reviewer).toHaveLength(1)
    expect(s.reviewer[0].text).toContain('TK-7、TK-8')
  })

  it('主工作目录不干净：恢复干净（在主工作分支、无未提交改动、无 MERGE_HEAD）后才通知', async () => {
    const s = setup()
    s.state.status = ' M a.ts\n'
    s.tracker.defer('TK-7', 'dirty')
    await s.tracker.tick()
    s.state.status = ''
    s.state.branch = 'feature'
    await s.tracker.tick()
    s.state.branch = 'develop'
    s.state.mergeHead = true
    await s.tracker.tick()
    expect(s.reviewer).toEqual([])
    s.state.mergeHead = false
    await s.tracker.tick()
    expect(s.reviewer).toHaveLength(1)
  })

  it('不干净超过 30 分钟通知 Architect，只通知一次；期间不通知 reviewer', async () => {
    const s = setup()
    s.state.status = ' M a.ts\n'
    s.tracker.defer('TK-7', 'dirty')
    s.clock.advance(DIRTY_ALERT_MS - 1000)
    await s.tracker.tick()
    expect(s.architect).toEqual([])
    s.clock.advance(2000)
    await s.tracker.tick()
    expect(s.architect).toHaveLength(1)
    expect(s.architect[0].text).toBe(dirtyAlertMessage(['TK-7'], 30, '有未提交改动（1 项）：\n- a.ts（已修改）'))
    await s.tracker.tick()
    expect(s.architect).toHaveLength(1)
    expect(s.reviewer).toEqual([])
  })

  it('任务已离开 review（别处合并 / 打回）则丢弃记录，不再通知', async () => {
    const s = setup()
    s.files.add('/repo/.git/flagship-release.lock')
    s.tracker.defer('TK-7', 'release_lock')
    s.state.taskStatus = 'merged'
    s.files.clear()
    await s.tracker.tick()
    expect(s.reviewer).toEqual([])
    expect(s.tracker.pending).toEqual([])
  })

  it('stop 后不再检查', async () => {
    const s = setup()
    s.files.add('/repo/.git/flagship-release.lock')
    s.tracker.start()
    s.tracker.defer('TK-7', 'release_lock')
    s.tracker.stop()
    s.files.clear()
    s.clock.advance(DEFER_CHECK_MS * 5)
    await flush()
    expect(s.reviewer).toEqual([])
  })
})

describe('notifyMergeEvent：合并请求 / 结果由 app 通知（TK-422）', () => {
  const run = async (t: Task, kind: 'merge_requested' | 'merge_result', seq = 1, reviewer: string | null = 'p-reviewer') => {
    const sent: { to: string; key: string; text: string }[] = []
    await notifyMergeEvent(
      { getTask: async () => t, label: (n) => `W-9（${n}）`, reviewerName: () => reviewer ?? undefined, deliver: (to, key, text) => sent.push({ to, key, text }) },
      kind,
      t.id,
      seq
    )
    return sent
  }
  it('合并请求时资源不处于共享（TK-492）：不交给 reviewer，走合并暂缓（原因「资源被独占至 HH:MM」）', async () => {
    const sent: { to: string; key: string; text: string }[] = []
    const deferred: { id: string; reason: string }[] = []
    const deps = {
      getTask: async () => task({ assignee: 'p-w2' }),
      label: (n: string) => n,
      reviewerName: () => 'p-reviewer',
      deliver: (to: string, key: string, text: string) => void sent.push({ to, key, text }),
      deferForResource: async (id: string, reason: string) => void deferred.push({ id, reason })
    }
    await notifyMergeEvent({ ...deps, resourceBusy: () => '资源被独占至 08:00' }, 'merge_requested', 'TK-7', 1)
    expect(sent).toEqual([])
    expect(deferred).toEqual([{ id: 'TK-7', reason: '资源被独占至 08:00' }])
    await notifyMergeEvent({ ...deps, resourceBusy: () => undefined }, 'merge_requested', 'TK-7', 2)
    expect(sent).toHaveLength(1)
  })

  it('合并请求时合并检查还没配置好（TK-723）：不交给 reviewer，记下原因', async () => {
    const sent: string[] = []
    const deferred: string[] = []
    const deps = { getTask: async () => task(), label: (n: string) => n, reviewerName: () => 'p-reviewer', deliver: (to: string) => void sent.push(to), deferForChecks: async (_id: string, reason: string) => void deferred.push(reason) }
    await notifyMergeEvent({ ...deps, checksPending: async () => '还没配置好' }, 'merge_requested', 'TK-7', 1)
    expect([sent, deferred]).toEqual([[], ['还没配置好']])
    await notifyMergeEvent({ ...deps, checksPending: async () => undefined }, 'merge_requested', 'TK-7', 2)
    expect(sent).toEqual(['p-reviewer'])
  })

  it('合并请求 → reviewer，key 按任务号（排队中重复不重复注入由 enqueueOnce 保证）', async () => {
    const sent = await run(task({ assignee: 'p-w2', branch: 'b' }), 'merge_requested')
    expect(sent).toEqual([{ to: 'p-reviewer', key: 'merge-request:TK-7', text: mergeRequestMessage(task({ branch: 'b' }), 'W-9（p-w2）') }])
    expect(await run(task(), 'merge_requested', 1, null)).toEqual([])
  })
  it('因检查失败被打回时附上直改线索（D-122），其他结果不附', async () => {
    const text = async (t: Task): Promise<string> => {
      const sent: string[] = []
      await notifyMergeEvent({ getTask: async () => t, label: (n) => n, reviewerName: () => 'p-reviewer', deliver: (_to, _k, x) => void sent.push(x), quickNotice: async () => '先看直改 D-9' }, 'merge_result', t.id, 1)
      return sent[0] ?? ''
    }
    expect(await text(task({ status: 'rejected', assignee: 'p-w2', lastRejection: { reason: 'checks_failed', at: '' } }))).toContain('先看直改 D-9')
    expect(await text(task({ status: 'rejected', assignee: 'p-w2', lastRejection: { reason: 'conflict', at: '' } }))).not.toContain('直改')
    expect(await text(task({ status: 'merged', assignee: 'p-w2' }))).not.toContain('直改')
  })

  it('合并结果 → 任务负责人；每次结果各一条（key 带事件序号）；负责人缺失时用 lastAssignee', async () => {
    const merged = await run(task({ status: 'merged', assignee: 'p-w2' }), 'merge_result', 5)
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({ to: 'p-w2', key: 'merge-result:TK-7:5' })
    expect(merged[0].text).toContain('已合并')
    const rejected = await run(task({ status: 'rejected', assignee: 'p-w2', lastRejection: { reason: 'conflict', at: '', conflicts: ['x'] } }), 'merge_result', 9)
    expect(rejected[0].key).toBe('merge-result:TK-7:9')
    expect(rejected[0].text).toContain('合并被打回')
    expect((await run(task({ status: 'merged', lastAssignee: 'p-w3' }), 'merge_result'))[0].to).toBe('p-w3')
    expect(await run(task({ status: 'merged' }), 'merge_result')).toEqual([])
  })
  it('Architect 自己执行的任务（TK-418 selfAssign）：负责人就是 Architect，结果发给它', async () => {
    const sent = await run(task({ status: 'merged', assignee: 'p-architect' }), 'merge_result')
    expect(sent[0].to).toBe('p-architect')
  })
})
