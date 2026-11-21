import { describe, expect, it } from 'vitest'
import { detailKindOf, eventRefTarget, isRoadmapRef } from '../../src/renderer/components/labels'

const names = ['flagship-triage', 'flagship-worker-1']

describe('eventRefTarget', () => {
  it('discussion and task ids open their detail', () => {
    expect(eventRefTarget('D-3', names)).toBe('D-3')
    expect(eventRefTarget('TK-12', names)).toBe('TK-12')
  })
  it('session names map to session:<name>', () => {
    expect(eventRefTarget('flagship-worker-1', names)).toBe('session:flagship-worker-1')
  })
  it('anything else is plain text (null)', () => {
    for (const r of ['sessions', 'flagship-other', 'D-', 'TK-x', 'D-1x', '']) expect(eventRefTarget(r, names)).toBeNull()
  })
})

describe('detailKindOf', () => {
  it('classifies drawer refs; unknown refs are not treated as discussions', () => {
    expect(detailKindOf('D-1')).toBe('discussion')
    expect(detailKindOf('TK-2')).toBe('task')
    expect(detailKindOf('session:x')).toBe('session')
    expect(detailKindOf('sessions')).toBe('unknown')
    // 阶段引用（TK-258）：在 Roadmap 面板里选中该阶段
    expect(detailKindOf('roadmap')).toBe('roadmap')
    expect(detailKindOf('P-2')).toBe('roadmap')
    expect(detailKindOf('P-')).toBe('unknown')
    expect(isRoadmapRef('P-12')).toBe(true)
    expect(isRoadmapRef('TK-1')).toBe(false)
    expect(isRoadmapRef(null)).toBe(false)
  })
})
