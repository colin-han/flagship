import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { Task } from '../../../src/shared/types'

/** 父任务与子任务（docs/requirements/subtasks.md）：存储层的校验与连带状态。 */
let dir: string
let board: BoardStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'board-main-'))
  board = new BoardStore(dir, new EventLog(dir))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

type Input = Parameters<BoardStore['createTask']>[0]
const mk = (o: Partial<Input> = {}): Promise<Task> => board.createTask({ title: 'T', body: 'b', priority: 'P1', createdBy: 'architect', level: 3, ...o })
const start = async (id: string): Promise<void> => {
  await board.dispatchTask(id, 'w')
  await board.claimTask(id, 'w', `task/${id}`)
}
const land = async (id: string): Promise<void> => {
  await start(id)
  await board.updateTask(id, 'w', { status: 'review' })
  await board.updateTask(id, 'flagship', { status: 'merged' })
}
const statuses = async (...ids: string[]): Promise<string[]> => Promise.all(ids.map(async (id) => (await board.getTask(id)).status))

describe('建立', () => {
  it('普通任务不受影响；子任务沿用父任务的阶段；重新读取后字段还在', async () => {
    const p = await board.createPhase({ title: 'P', goal: 'g', actor: 'architect' })
    const plain = await mk()
    const m = await mk({ tentative: true, phase: p.id })
    const s = await mk({ parentId: m.id })
    expect([plain.main, plain.parentId]).toEqual([undefined, undefined])
    expect(await new BoardStore(dir, new EventLog(dir)).getTask(m.id)).toMatchObject({ main: { tentative: true } })
    expect(await board.getTask(s.id)).toMatchObject({ parentId: m.id, phase: p.id })
  })

  it('只有一层；不能自己执行；没打开「app 自动合并」时拒绝并说明原因', async () => {
    const m = await mk({ tentative: false })
    const s = await mk({ parentId: m.id })
    await expect(mk({ parentId: s.id })).rejects.toThrow('不能再有子任务')
    await expect(mk({ parentId: m.id, tentative: true })).rejects.toThrow('只有一层')
    await expect(mk({ parentId: m.id, selfAssign: true })).rejects.toThrow('selfAssign')
    board.parentTasksUnsupported = () => '没有打开 app 自动合并'
    await expect(mk({ parentId: m.id })).rejects.toThrow('没有打开 app 自动合并')
    await expect(mk({ tentative: false })).rejects.toThrow('没有打开 app 自动合并')
    await expect(mk()).resolves.toBeDefined()
  })

  it('没开工的普通任务可以改成子任务；开过工、被外面依赖、已属于别的父任务的不行', async () => {
    const m = await mk({ tentative: false })
    const a = await mk()
    expect((await board.updateTask(a.id, 'architect', { parentId: m.id })).parentId).toBe(m.id)
    const other = await mk({ tentative: false })
    await expect(board.updateTask(a.id, 'architect', { parentId: other.id })).rejects.toThrow('不能改到别处')
    const b = await mk()
    await start(b.id)
    await expect(board.updateTask(b.id, 'architect', { parentId: m.id })).rejects.toThrow('已经开工')
    const c = await mk()
    await mk({ dependsOn: [c.id] })
    await expect(board.updateTask(c.id, 'architect', { parentId: m.id })).rejects.toThrow('外面的任务不能依赖子任务')
  })

  it('尝试性：Architect 只能改成尝试性，改回普通只有用户可以', async () => {
    const m = await mk({ tentative: false })
    await board.updateTask(m.id, 'architect', { tentative: true })
    await expect(board.updateTask(m.id, 'architect', { tentative: false })).rejects.toThrow('只有用户')
    expect((await board.updateTask(m.id, 'user', { tentative: false })).main).toEqual({ tentative: false })
  })
})

describe('状态', () => {
  it('子任务没做完：父任务不能派单、不能请求合并；不能直接标为已完成', async () => {
    const m = await mk({ tentative: false })
    await expect(board.dispatchTask(m.id, 'w')).rejects.toThrow('子任务全部完成')
    const s = await mk({ parentId: m.id })
    await land(s.id)
    await start(m.id)
    await expect(board.updateTask(m.id, 'w', { status: 'done' })).rejects.toThrow('merge_request')
  })

  it('没有用户确认：任何人都不能把尝试性的父任务记为已合并', async () => {
    const m = await mk({ tentative: true })
    await land((await mk({ parentId: m.id })).id)
    await start(m.id)
    await board.updateTask(m.id, 'w', { status: 'review' })
    for (const who of ['architect', 'flagship', 'user']) await expect(board.updateTask(m.id, who, { status: 'merged' })).rejects.toThrow('确认话题')
  })

  it('取消父任务：没做完的子任务一起取消并通知负责人，已合入的不动，分支保留', async () => {
    const m = await mk({ tentative: false })
    const [a, b, c] = [await mk({ parentId: m.id }), await mk({ parentId: m.id }), await mk({ parentId: m.id })]
    await land(a.id)
    await start(b.id)
    const told: string[] = []
    board.onTaskWithdrawn = (id, owner) => void told.push(`${id} ${owner}`)
    await board.updateTask(m.id, 'user', { status: 'cancelled' })
    expect(await statuses(a.id, b.id, c.id)).toEqual(['merged', 'cancelled', 'cancelled'])
    expect([(await board.getTask(b.id)).branch, told]).toEqual([`task/${b.id}`, [`${b.id} w`]])
  })

  it('验收人因大问题挂起后加了子任务：父任务回到等子任务，做完可以再派', async () => {
    const m = await mk({ tentative: false })
    await land((await mk({ parentId: m.id })).id)
    await start(m.id)
    await board.updateTask(m.id, 'w', { status: 'blocked', waitFor: { reason: '导出整个不能用' } })
    const s = await mk({ parentId: m.id })
    expect(await statuses(m.id)).toEqual(['todo'])
    await land(s.id)
    await expect(board.dispatchTask(m.id, 'w2')).resolves.toBeDefined()
  })

  it('外面依赖父任务的，等父任务合回才解除', async () => {
    const m = await mk({ tentative: false })
    const outside = await mk({ dependsOn: [m.id] })
    await land((await mk({ parentId: m.id })).id)
    expect(await statuses(outside.id)).toEqual(['blocked'])
    await land(m.id)
    expect(await statuses(outside.id)).toEqual(['todo'])
  })
})
