import { describe, expect, it } from 'vitest'
import { assertArtifactWriter, type ArtifactToolContext } from '../../../src/main/mcp/artifactTools'
import type { BoardStore } from '../../../src/main/store/boardStore'
import type { ProjectConfig, Task } from '../../../src/shared/types'

const tasks: Record<string, Partial<Task>> = {
  'TK-1': { id: 'TK-1', title: '改写 report.md 的结论', body: '', status: 'in_progress', assignee: 'p-worker-1' },
  'TK-2': { id: 'TK-2', title: '别的任务', body: '不相关', status: 'in_progress', assignee: 'p-worker-1' },
  'TK-3': { id: 'TK-3', title: 'report.md', body: '', status: 'review', assignee: 'p-worker-1' },
  'TK-4': { id: 'TK-4', title: 'report.md', body: '', status: 'in_progress', assignee: 'p-worker-2' }
}
const board = { getTask: async (id: string) => tasks[id] as Task } as unknown as BoardStore
const project = { slug: 'p', artifactDir: 'docs', sessions: [{ role: 'architect' }, { role: 'triage' }, { role: 'worker-1' }, { role: 'worker-2' }] } as unknown as ProjectConfig
const sessionNames = { architect: 'p-architect', triage: 'p-triage', 'worker-1': 'p-worker-1', 'worker-2': 'p-worker-2' }
const as = (session: string): ArtifactToolContext => ({ project, session, sessionNames, board })

describe('artifact 写权限（TK-339）', () => {
  it('architect 可写', async () => {
    await expect(assertArtifactWriter(as('p-architect'), 'report.md', undefined)).resolves.toBeUndefined()
  })

  it('infra 角色只读', async () => {
    await expect(assertArtifactWriter(as('p-triage'), 'report.md', 'TK-1')).rejects.toThrow('只有 architect')
  })

  it('worker：须带自己负责、执行中、提到该文档的任务', async () => {
    await expect(assertArtifactWriter(as('p-worker-1'), 'report.md', undefined)).rejects.toThrow('task=')
    await expect(assertArtifactWriter(as('p-worker-1'), 'report.md', 'TK-1')).resolves.toBeUndefined()
    await expect(assertArtifactWriter(as('p-worker-1'), 'report.md', 'TK-2')).rejects.toThrow('没有提到文档')
    await expect(assertArtifactWriter(as('p-worker-1'), 'report.md', 'TK-3')).rejects.toThrow('不在执行中')
    await expect(assertArtifactWriter(as('p-worker-1'), 'report.md', 'TK-4')).rejects.toThrow('负责人不是你')
  })
})
