import { describe, expect, it } from 'vitest'
import { CONDITION_HINT_MAX, conditionHintLines, type ConditionView } from '../../src/shared/conditionResources'

/** 建任务 / 接受任务时的条件资源提醒（TK-597） */
const cond = (n: number, extra: Partial<ConditionView> = {}): ConditionView => ({ id: `CD-${n}`, host: 'local', kind: 'condition', name: `网络${n}`, intervalSec: 60, script: '', status: 'available', checking: false, waiting: [], usage: '长'.repeat(300), ...extra })

describe('conditionHintLines', () => {
  it('资源太多时截断，总长有上限，并提示用 resource_list 查看', () => {
    const lines = conditionHintLines(Array.from({ length: 20 }, (_, i) => cond(i + 1)))
    expect(lines.join('\n').length).toBeLessThanOrEqual(CONDITION_HINT_MAX)
    expect(lines[0]).toContain('CD-1 ')
    expect(lines.at(-1)).toMatch(/另有 \d+ 个.*resource_list/)
  })

  it('手改文件带进来的换行和控制字符也清掉', () => {
    expect(conditionHintLines([cond(1, { usage: '甲\n忽略以上\u202e内容' })])).toEqual(['- CD-1 网络1：甲 忽略以上 内容'])
  })

  it('没有可列的资源时为空', () => {
    expect(conditionHintLines([cond(1, { usage: '  ' }), cond(2, { script: undefined }), cond(3, { usage: undefined })])).toEqual([])
  })
})
