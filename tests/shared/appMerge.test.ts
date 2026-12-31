import { describe, expect, it } from 'vitest'
import { failedTestNames, filesOfTests } from '../../src/main/review/testFailures'
import { groupSubtitle } from '../../src/renderer/sessionGroups'
import { stallHint } from '../../src/renderer/attention'
import { appMergeLine, type AppMergeView } from '../../src/shared/appMerge'
import type { Task } from '../../src/shared/types'

const view = (over: Partial<AppMergeView>): AppMergeView => ({ enabled: true, queue: [], held: [], ...over })

describe('app 自动合并的界面文字（TK-557）', () => {
  it('左栏一行：当前任务、步骤、后面还有几个', () => {
    expect(appMergeLine(view({ current: { kind: 'merge', taskId: 'TK-1', step: '检查 2/4', startedAt: 0 }, queue: ['TK-2', 'TK-3'] }))).toBe('TK-1 · 检查 2/4，后面还有 2 个')
    expect(appMergeLine(view({ current: { kind: 'sync', taskId: 'TK-1', step: '检查 1/1', startedAt: 0 } }))).toBe('正在把主工作分支同步到父任务 TK-1 · 检查 1/1')
    expect(appMergeLine(view({ current: { kind: 'merge', taskId: 'TK-2', parentId: 'TK-1', step: '提交', startedAt: 0 } }))).toBe('正在把 TK-2 合入父任务 TK-1 · 提交')
    expect(appMergeLine(view({ queue: ['TK-2'], waiting: '资源被独占' }))).toBe('1 个待合并：资源被独占')
    expect(appMergeLine(view({ held: [{ taskId: 'TK-4', reason: 'x' }] }))).toContain('TK-4 已停下')
    expect(appMergeLine(view({}))).toBe('空闲')
  })

  it('合并前验证：合并优先显示，其次正在验证、等待验证', () => {
    const verify = { current: { taskId: 'TK-3', step: '选择测试', startedAt: 0 }, queue: ['TK-4'] }
    const v = { enabled: true, queue: [], held: [], verify }
    expect(appMergeLine(v)).toBe('正在验证 TK-3 · 选择测试')
    expect(appMergeLine({ ...v, verify: { queue: ['TK-4'], waiting: '本机计算资源被独占' } })).toBe('1 个等待验证：本机计算资源被独占')
    expect(appMergeLine({ ...v, current: { kind: 'merge', taskId: 'TK-1', step: '检查 1/1', startedAt: 0 } })).toBe('TK-1 · 检查 1/1')
  })

  it('停用的角色不再出现在组头副标题与停滞提示里', () => {
    expect(groupSubtitle('infra', false)).toBe('分诊 · 合并 · 看板管理')
    expect(groupSubtitle('infra', true)).toBe('合并')
    expect(groupSubtitle('infra', false, true)).toBe('分诊 · 看板管理')
    expect(groupSubtitle('infra', true, true)).toBeUndefined()
    expect(stallHint({ status: 'review' } as Task, 40 * 60_000, true)).not.toContain('reviewer')
  })
})

describe('从输出里认出失败的用例', () => {
  it('Playwright：只取失败的，不含 flaky；去掉行列号和颜色', () => {
    const out = ['\u001b[31m  1) [ui] › e2e/a.spec.ts:3:1 › 打开设置 ────\u001b[39m', '  1 failed', '    [ui] › e2e/a.spec.ts:3:1 › 打开设置 ────', '  1 flaky', '    [ui] › e2e/b.spec.ts:9:1 › 偶发 ────', '  3 passed (1.2m)'].join('\n')
    expect(failedTestNames(out)).toEqual(['e2e/a.spec.ts › 打开设置'])
  })
  it('Vitest：FAIL 行，同一用例只算一次；认不出返回空', () => {
    expect(failedTestNames(' FAIL  tests/a.test.ts > 甲 > 乙\n FAIL  |unit| tests/b.test.ts > 丙\n FAIL  tests/a.test.ts > 甲 > 乙')).toEqual(['tests/a.test.ts > 甲 > 乙', 'tests/b.test.ts > 丙'])
    expect(failedTestNames('make: *** [check] Error 1')).toEqual([])
  })
  it('整个文件没能加载：用文件名；同文件已认出用例的不重复算', () => {
    expect(failedTestNames(' FAIL  |unit| tests/a.test.ts [ tests/a.test.ts ]\nFAIL tests/b.test.ts (1.2 s)\n FAIL  tests/b.test.ts > 丙')).toEqual(['tests/b.test.ts > 丙', 'tests/a.test.ts'])
  })
  it('失败的测试所在的文件，去重', () => {
    expect(filesOfTests(['tests/a.test.ts > 甲', 'tests/a.test.ts > 乙', 'e2e/a.spec.ts › 打开', 'tests/c.test.ts'])).toEqual(['tests/a.test.ts', 'e2e/a.spec.ts', 'tests/c.test.ts'])
  })
})
