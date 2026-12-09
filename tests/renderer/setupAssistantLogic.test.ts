import { describe, expect, it } from 'vitest'
import { applyDraftOp, emptyDraft } from '../../src/shared/setupDraft'
import { setupCreateBlock } from '../../src/renderer/setupAssistantLogic'

describe('setupAssistantLogic', () => {
  it('创建按钮的阻塞原因', () => {
    let d = emptyDraft({ name: 'Demo' })
    expect(setupCreateBlock(null, 'demo')).toMatch(/还没启动/)
    expect(setupCreateBlock(d, 'demo')).toMatch(/主工作分支/)
    d = applyDraftOp(d, { op: 'settings', patch: { mainBranch: 'develop' } })
    expect(setupCreateBlock(d, 'Bad')).toMatch(/标识/)
    expect(setupCreateBlock(d, 'demo')).toBeNull()
    expect(setupCreateBlock(applyDraftOp(d, { op: 'settings', patch: { name: ' ' } }), 'demo')).toMatch(/名称/)
  })
})
