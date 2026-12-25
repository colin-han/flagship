import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { declaredDependencies, dependencyMessage, DependencyNotices, findDependencyIssues } from '../../../src/main/project/dependencyCheck'
import type { Task } from '../../../src/shared/types'

type T = Pick<Task, 'id' | 'title' | 'status' | 'dependsOn' | 'body'>
const task = (id: string, o: Partial<T> = {}): T => ({ id, title: `任务 ${id}`, status: 'todo', body: '', ...o })
const kinds = (all: T[]): string[] => findDependencyIssues(all).map((i) => i.key)

describe('依赖检查（TK-555）', () => {
  it('依赖的任务不存在', () => {
    expect(kinds([task('TK-1', { dependsOn: ['TK-9'] })])).toEqual(['missing:TK-1:TK-9'])
  })

  it('依赖的任务已取消；依赖已完成不算', () => {
    expect(kinds([task('TK-1', { dependsOn: ['TK-2', 'TK-3'] }), task('TK-2', { status: 'cancelled' }), task('TK-3', { status: 'merged' })])).toEqual(['cancelled:TK-1:TK-2'])
  })

  it('依赖成环只报一次；已收尾的任务不参与', () => {
    const a = task('TK-1', { dependsOn: ['TK-2'] })
    const b = task('TK-2', { dependsOn: ['TK-3'] })
    expect(kinds([a, b, task('TK-3', { dependsOn: ['TK-1'] }), task('TK-4', { dependsOn: ['TK-1'] })])).toEqual(['cycle:TK-1,TK-2,TK-3'])
    expect(kinds([a, b, task('TK-3', { status: 'merged', dependsOn: ['TK-1'] })])).toEqual([])
  })

  it('正文写了依赖却没登记；已登记、否定说法、自身、已完成、不存在的编号不报', () => {
    const others = [task('TK-2'), task('TK-3'), task('TK-4', { status: 'done' })]
    expect(kinds([task('TK-1', { body: '## 背景\n依赖 TK-2、TK-3。' }), ...others])).toEqual(['undeclared:TK-1:TK-2', 'undeclared:TK-1:TK-3'])
    expect(kinds([task('TK-1', { body: '前置任务：TK-2', dependsOn: ['TK-2'] }), ...others])).toEqual([])
    expect(kinds([task('TK-1', { body: '不依赖 TK-2，无前置 TK-3，依赖 TK-1，依赖 TK-4，依赖 TK-99' }), ...others])).toEqual([])
  })

  it('进展记录、代码块、引用里的转述不算声明', () => {
    expect(declaredDependencies('依赖 TK-2\n```\n依赖 TK-3\n```\n> 依赖 TK-4\n\n## 进展记录\n- 2026-01-01 10:00 · a：依赖 TK-5')).toEqual(['TK-2'])
  })

  describe('通知去重', () => {
    let dir: string
    beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'fs-dep-'))))
    afterEach(() => rm(dir, { recursive: true, force: true }))

    it('同一问题只通知一次（重启后也是）；消失后再出现重新通知', async () => {
      const issues = findDependencyIssues([task('TK-1', { dependsOn: ['TK-9'] })])
      expect(await new DependencyNotices(dir).takeNew(issues)).toEqual(issues)
      expect(await new DependencyNotices(dir).takeNew(issues)).toEqual([])
      expect(await new DependencyNotices(dir).takeNew([])).toEqual([])
      expect(await new DependencyNotices(dir).takeNew(issues)).toEqual(issues)
      expect(dependencyMessage(issues)).toContain('TK-1《任务 TK-1》依赖的 TK-9 不存在')
    })
  })
})
