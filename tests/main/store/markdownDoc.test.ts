import { describe, expect, it } from 'vitest'
import { parseDoc, serializeDoc } from '../../../src/main/store/markdownDoc'

describe('markdownDoc', () => {
  it('serializeDoc/parseDoc round-trip', () => {
    const meta = { id: 'D-1', subscribers: ['a', 'b'] }
    const body = '问题陈述\n\n## 讨论记录\n### x\n内容\n'
    const parsed = parseDoc<typeof meta>(serializeDoc(meta, body))
    expect(parsed.meta).toEqual(meta)
    expect(parsed.body.trim()).toBe(body.trim())
  })
})
