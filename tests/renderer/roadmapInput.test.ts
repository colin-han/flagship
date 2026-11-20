import { describe, expect, it } from 'vitest'
import { roadmapExchanges, roadmapTargetLabel } from '../../src/renderer/phaseLogic'

const ev = (seq: number, kind: string, actor: string, text: string, targetRef?: string): { seq: number; ts: string; actor: string; kind: string; text: string; targetRef?: string } => ({ seq, ts: `2026-11-20T10:00:0${seq % 10}Z`, actor, kind, text, ...(targetRef ? { targetRef } : {}) })

describe('Roadmap 面板输入框逻辑（TK-233）', () => {
  it('目标提示：选了阶段 / 没选', () => {
    expect(roadmapTargetLabel('P-2')).toBe('→ 关于 P-2')
    expect(roadmapTargetLabel(undefined)).toBe('→ 关于 Roadmap')
  })

  it('往来：只取发给 Roadmap / 阶段的用户消息，回执取其后到下一条之前 architect 的第一条 message_to_user', () => {
    const events = [
      ev(1, 'user_input', 'user', '无关消息'),
      ev(2, 'user_input', 'user', '给 P-2 加验证条件', 'P-2'),
      ev(3, 'message_to_user', 'alpha-worker-1', '别人的消息'),
      ev(4, 'message_to_user', 'alpha-architect', '已在 P-2 增加验证条件'),
      ev(5, 'user_input', 'user', 'P-2 和 P-3 合并', 'Roadmap'),
      ev(6, 'user_input', 'user', '讨论回复', 'D-3')
    ]
    const x = roadmapExchanges(events)
    expect(x.map((e) => [e.target, e.text, e.reply?.text])).toEqual([
      ['P-2', '给 P-2 加验证条件', '已在 P-2 增加验证条件'],
      ['Roadmap', 'P-2 和 P-3 合并', undefined]
    ])
  })

  it('只保留最近 limit 条', () => {
    const events = Array.from({ length: 8 }, (_, i) => ev(i + 1, 'user_input', 'user', `m${i + 1}`, 'Roadmap'))
    expect(roadmapExchanges(events, 3).map((e) => e.text)).toEqual(['m6', 'm7', 'm8'])
  })
})
