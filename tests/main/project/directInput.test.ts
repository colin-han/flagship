import { describe, expect, it } from 'vitest'
import { directMessage, inputKey, inputSeqOfKey, targetMarkOf, transcriptHasInput } from '../../../src/main/project/directInput'

describe('直接送达的正文（TK-555）', () => {
  it('首行编号、引用、标记、原文、附件依次排列，原文不改', () => {
    const text = directMessage(7, '  看这里 `a`\n第二行', {
      replyTo: { seq: 3, actor: 'demo-worker-1', ts: 'x', excerpt: '做完了' },
      configTargets: [{ kind: 'monitor', name: 'm1' }],
      attachments: [{ n: 1, path: '/repo/a.png', mime: 'image/png' }]
    })
    expect(text.startsWith('[input #7]\n[回复 #3 demo-worker-1："做完了"]\n用户消息：[调整 Monitor m1]\n  看这里 `a`\n第二行')).toBe(true)
    expect(text).toContain('/repo/a.png')
  })

  it('skill 请求保持「用户消息：/名字 …」', () => {
    expect(directMessage(1, '/review 看看')).toBe('[input #1]\n用户消息：/review 看看')
  })

  it('key 与编号互转；其他 key 不算用户输入', () => {
    expect(inputSeqOfKey(inputKey(12))).toBe(12)
    expect(inputSeqOfKey('input-moved:12:x')).toBeUndefined()
  })

  it('从排给 triage 的正文里取回对象标记；用户自己写的同样开头不算', () => {
    expect(targetMarkOf('[input #3] [to: demo-architect]\n[关于文件 a.ts#L3，讨论 D-1]\n改这里', '改这里')).toBe('[关于文件 a.ts#L3，讨论 D-1]')
    expect(targetMarkOf('[input #3]\n[关于 x]\n改', '[关于 x]\n改')).toBeUndefined()
    expect(targetMarkOf('[input #3]\n你好', '你好')).toBeUndefined()
  })

  it('会话记录里按 JSON 转义的换行匹配编号，不会把 #1 认成 #12', () => {
    const line = JSON.stringify({ type: 'user', message: { content: directMessage(12, '你好') } })
    expect(transcriptHasInput(line, 12)).toBe(true)
    expect(transcriptHasInput(line, 1)).toBe(false)
  })
})
