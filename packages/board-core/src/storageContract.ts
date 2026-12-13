import type { BoardTask, Discussion, Phase } from './types'
import type { BoardEventInput, StoragePort } from './storage'

// StoragePort 的契约检查（D-108 M0）：宿主实现可以用它自测。不依赖测试框架，失败抛错。

const at = '2026-01-01T00:00:00.000Z'
const sample = {
  discussion: (id: string): Discussion => ({ id, title: `讨论 ${id}`, status: 'discussing', createdBy: 'user', subscribers: [], linkedDocs: [], createdAt: at, updatedAt: at, body: '主题\n\n## 讨论记录\n' }),
  task: (id: string): BoardTask => ({ id, title: `任务 ${id}`, status: 'todo', priority: 'P1', createdBy: 'user', createdAt: at, updatedAt: at, body: '## 背景\n\n## 进展记录\n' }),
  phase: (id: string, order: number): Phase => ({ id, title: `阶段 ${id}`, status: 'planned', order, createdAt: at, updatedAt: at, goal: '目标' })
}

function check(cond: boolean, what: string): void {
  if (!cond) throw new Error(`StoragePort 契约不满足：${what}`)
}

async function rejects(p: Promise<unknown>, what: string): Promise<void> {
  const ok = await p.then(
    () => false,
    () => true
  )
  check(ok, what)
}

/**
 * 在一个空存储上跑契约检查：新建 / 覆盖 / 按编号升序列出 / 不存在时抛错 / 事件可追加。
 * events 用来读回追加的事件（宿主自己的读取方式），不提供则只检查 appendEvent 不抛错。
 */
export async function checkStorageContract(s: StoragePort, events?: () => Promise<readonly BoardEventInput[]>): Promise<void> {
  for (const id of ['D-10', 'D-2']) await s.putDiscussion(sample.discussion(id))
  for (const id of ['TK-10', 'TK-2']) await s.putTask(sample.task(id))
  await s.putPhase(sample.phase('P-10', 2))
  await s.putPhase(sample.phase('P-2', 1))
  check((await s.listDiscussions()).map((d) => d.id).join() === 'D-2,D-10', 'listDiscussions 按编号升序')
  check((await s.listTasks()).map((t) => t.id).join() === 'TK-2,TK-10', 'listTasks 按编号升序')
  check((await s.listPhases()).map((p) => p.id).join() === 'P-2,P-10', 'listPhases 按编号升序')

  const t = await s.getTask('TK-2')
  await s.putTask({ ...t, status: 'blocked', dependsOn: ['TK-10'], blockedOn: { reason: '等环境' } })
  const t2 = await s.getTask('TK-2')
  check(t2.status === 'blocked' && t2.dependsOn?.[0] === 'TK-10' && t2.blockedOn?.reason === '等环境' && t2.body === t.body, 'putTask 整体覆盖并保留正文')
  check((await s.listTasks()).length === 2, '覆盖不新增条目')

  const d = await s.getDiscussion('D-2')
  await s.putDiscussion({ ...d, status: 'settled', quick: true })
  const d2 = await s.getDiscussion('D-2')
  check(d2.status === 'settled' && d2.quick === true && d2.body === d.body, 'putDiscussion 整体覆盖并保留正文')

  const p = await s.getPhase('P-2')
  await s.putPhase({ ...p, status: 'active', goal: '新目标' })
  const p2 = await s.getPhase('P-2')
  check(p2.status === 'active' && p2.goal === '新目标', 'putPhase 整体覆盖')

  await rejects(s.getTask('TK-404'), 'getTask 不存在时抛错')
  await rejects(s.getDiscussion('D-404'), 'getDiscussion 不存在时抛错')
  await rejects(s.getPhase('P-404'), 'getPhase 不存在时抛错')

  await s.appendEvent({ actor: 'user', kind: 'task_updated', ref: 'TK-2', text: '契约检查' })
  if (events) check((await events()).some((e) => e.ref === 'TK-2' && e.text === '契约检查'), 'appendEvent 可读回')
}
