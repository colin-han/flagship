import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent } from '@shared/types'
import { groupTimeline } from '../../src/renderer/timelineGroups'

/** 混合事件：含用户输入、转发、告警 error、重发，覆盖 buildRouting / classifyEvents 的全部路径。 */
function gen(n: number): FlagshipEvent[] {
  const kinds: EventKind[] = ['task_updated', 'discussion_replied', 'session_status', 'user_input', 'routed', 'message_to_user', 'error', 'merge_result', 'input_resent']
  return Array.from({ length: n }, (_, k) => {
    const i = k + 1
    const kind = kinds[i % kinds.length]
    return {
      seq: i,
      ts: new Date(1_700_000_000_000 + i * 20_000).toISOString(),
      actor: 'flagship-worker-1',
      kind,
      ref: kind === 'routed' ? undefined : `TK-${i % 300}`,
      text: kind === 'merge_result' ? (i % 2 ? '被驳回 TK-1' : '已合并 TK-1') : kind === 'message_to_user' ? `# 标题 ${i % 7}\nbody` : kind === 'routed' ? '→ a: b' : `事件 ${i}`,
      inputSeq: kind === 'error' || kind === 'input_resent' ? i - 1 : undefined
    } as FlagshipEvent
  })
}

const time = (f: () => unknown): number => {
  const s = performance.now()
  f()
  return performance.now() - s
}

describe('groupTimeline 性能回归（TK-259）', () => {
  it('规模 ×4 时耗时约 ×4（线性），而不是 ×16', () => {
    const small = gen(10_000)
    const big = gen(40_000)
    groupTimeline(small) // 预热
    const best = (ev: FlagshipEvent[]): number => Math.min(...[0, 1, 2].map(() => time(() => groupTimeline(ev))))
    const ratio = best(big) / Math.max(best(small), 1)
    // 线性约 4；平方约 16。阈值放宽到 10，避免机器抖动导致 flaky。
    expect(ratio).toBeLessThan(10)
  })

  it('2 万条事件在宽松的绝对时间内完成', () => {
    const ev = gen(20_000)
    groupTimeline(ev)
    expect(Math.min(...[0, 1, 2].map(() => time(() => groupTimeline(ev))))).toBeLessThan(250)
  })
})
