import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { QuestionComment } from '../../packages/board-core/src'
import type { TimelineEntry } from '../../src/shared/timeline'
import { QuestionBody } from '../../src/renderer/components/timeline/Question'

vi.mock('../../src/renderer/store', () => ({ useStore: () => undefined }))
vi.mock('../../src/renderer/useNames', () => ({ Who: () => null }))
vi.mock('../../src/renderer/components/DiscussionForm', () => ({ DiscussionForm: () => createElement('form', null, '题目和选项') }))
vi.mock('../../src/renderer/components/Markdown', () => ({ Markdown: ({ children }: { children: string }) => createElement('p', null, children) }))

describe('带选择题的回复（TK-580）', () => {
  it('题目前的正文套用长内容折叠，题目和选项在折叠区之外', () => {
    const event: TimelineEntry = { seq: 1, ts: '2026-01-01T00:00:00.000Z', actor: 'demo-architect', kind: 'discussion_replied', text: '', message: true, body: '一段很长的说明' }
    const question: QuestionComment = { index: 0, key: 'k', questions: [], answered: false }
    const html = renderToStaticMarkup(createElement(QuestionBody, { event, discussionId: 'D-1', question }))
    expect(html).toBe('<div class="clamp"><p>一段很长的说明</p></div><form>题目和选项</form>')
  })
})
