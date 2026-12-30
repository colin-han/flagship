import { describe, expect, it } from 'vitest'
import { findCoordinatorRefs, type CoordinatorView } from '../../src/shared/coordinator'
import { withAnswerText } from '../../src/renderer/coordinatorStore'
import { isCoordinatorKey, shortcutAction } from '../../src/renderer/shortcuts'
import { shortcutKeys } from '../../src/shared/shortcutRegistry'
import { remarkCoordinatorRefs } from '../../src/renderer/refLinks'

const slugs = new Set(['demo', 'elm-query'])

describe('回答里的编号', () => {
  it('只认已知项目的 项目标识/编号', () => {
    const found = findCoordinatorRefs('看 demo/TK-3、elm-query/D-12（other/TK-1、TK-9、a/demo/TK-4、demo/TK-5-x 不算）和 demo/S-1。', slugs)
    expect(found.map((r) => `${r.slug}/${r.ref}`)).toEqual(['demo/TK-3', 'elm-query/D-12', 'demo/S-1'])
  })

  it('换成链接，行内代码也认，代码块和已有链接不动', () => {
    const tree = {
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: '看 demo/TK-3。' }, { type: 'inlineCode', value: 'demo/D-1' }, { type: 'link', url: 'x', children: [{ type: 'text', value: 'demo/TK-4' }] }] },
        { type: 'code', value: 'demo/TK-5' }
      ]
    }
    remarkCoordinatorRefs(slugs)()(tree)
    const [p, code] = tree.children
    expect(p.children?.map((c) => [c.type, (c as { url?: string }).url])).toEqual([['text', undefined], ['link', 'flagship-xref:demo/TK-3'], ['text', undefined], ['link', 'flagship-xref:demo/D-1'], ['link', 'x']])
    expect(code).toEqual({ type: 'code', value: 'demo/TK-5' })
  })
})

describe('快捷键', () => {
  const key = (over: object): KeyboardEvent => ({ code: 'KeyE', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, ...over }) as KeyboardEvent
  it('⇧⌘E 是协调者，⌘E 仍是主入口', () => {
    expect(shortcutKeys('coordinator')).toBe('⇧⌘E')
    expect(isCoordinatorKey(key({}), true)).toBe(true)
    expect(shortcutAction(key({}), true)).toBeNull()
    expect(isCoordinatorKey(key({ shiftKey: false }), true)).toBe(false)
    expect(shortcutAction(key({ shiftKey: false }), true)).toEqual({ kind: 'focusMain' })
    expect(isCoordinatorKey(key({ altKey: true }), true)).toBe(false)
    expect(isCoordinatorKey(key({ metaKey: false, ctrlKey: true }), false)).toBe(true)
  })
})

describe('withAnswerText', () => {
  const view: CoordinatorView = { status: 'busy', activity: null, messages: [{ id: 'q1', role: 'user', text: '一', at: 't' }, { id: 'q2', role: 'user', text: '二', at: 't' }] }
  it('回答插在它的问题后面，之后只更新文字', () => {
    const one = withAnswerText(view, 'a:q1', '甲')
    expect(one.messages.map((m) => m.id)).toEqual(['q1', 'a:q1', 'q2'])
    expect(withAnswerText(one, 'a:q1', '甲乙').messages.map((m) => m.text)).toEqual(['一', '甲乙', '二'])
    expect(withAnswerText(view, 'a:none', 'x')).toBe(view)
  })
})
