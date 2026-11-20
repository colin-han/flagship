import { beforeEach, describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Task } from '../../src/shared/types'
import { canComment } from '../../src/shared/comments'
import { useStore } from '../../src/renderer/store'
import { commentDraftKey } from '../../src/renderer/commentLogic'
import { describeBlocker, type BlockerContext } from '../../src/renderer/updateLogic'
import { ClosedCommentDraft } from '../../src/renderer/components/DetailDrawer'

/** 留言草稿与关闭的留言框（TK-239）：任务进入 review 后草稿仍在、阻塞仍在，界面给出只读草稿与清除入口；对象不存在时重启提示里可清除。 */

const task = (status: Task['status']): Task => ({ id: 'TK-7', title: 't', status, priority: 'P1', createdBy: 'a', body: '', comments: [] }) as unknown as Task
const KEY = commentDraftKey('TK-7')
const BLOCKER = `discussion-draft:${KEY}`

beforeEach(() => {
  useStore.setState({ drafts: {}, restartBlockers: new Set(), detailImages: {} })
})

describe('任务从 in_progress 变为 review：草稿与阻塞保留', () => {
  it('草稿登记阻塞；任务状态变化不影响；清除后阻塞解除', () => {
    useStore.getState().setDraft(KEY, '写到一半的留言')
    expect(useStore.getState().restartBlockers.has(BLOCKER)).toBe(true)
    // 任务状态变化（in_progress → review）不会动 store 里的草稿；canComment 变 false 只改界面
    expect(canComment(task('in_progress').status)).toBe(true)
    expect(canComment(task('review').status)).toBe(false)
    expect(useStore.getState().drafts[KEY]).toBe('写到一半的留言')
    expect(useStore.getState().restartBlockers.has(BLOCKER)).toBe(true)
    useStore.getState().setDraft(KEY, '')
    expect(useStore.getState().restartBlockers.has(BLOCKER)).toBe(false)
  })

  it('留言已关闭且有草稿：显示只读草稿、「复制并清除」「清除草稿」，承载阻塞定位键', () => {
    const props = { blockingProps: { 'data-restart-blocking': 'true', 'data-blocker-key': 'task-comment:TK-7' }, onCopyClear: () => undefined, onClear: () => undefined }
    const html = renderToStaticMarkup(createElement(ClosedCommentDraft, { draft: '写到一半的留言', ...props }))
    expect(html).toContain('data-testid="closed-comment-draft-text"')
    expect(html).toContain('写到一半的留言')
    expect(html).toContain('复制并清除')
    expect(html).toContain('清除草稿')
    expect(html).toContain('data-blocker-key="task-comment:TK-7"')
    expect(html).toContain('data-blocker-focus')
  })

  it('留言已关闭且没有草稿：只有关闭提示', () => {
    const html = renderToStaticMarkup(createElement(ClosedCommentDraft, { draft: '  ', blockingProps: {}, onCopyClear: () => undefined, onClear: () => undefined }))
    expect(html).toContain('comment-closed')
    expect(html).not.toContain('closed-comment-draft')
  })
})

describe('describeBlocker：关闭 / 不存在的对象（RestartNotice 用）', () => {
  const ctx = (tasks: BlockerContext['tasks'], discussions: BlockerContext['discussions'] = [], loaded = true): BlockerContext => ({ loaded, tasks, discussions })
  it('任务留言已关闭：文案说明，点击定位到该任务详情并聚焦清除按钮（focusKey）', () => {
    const d = describeBlocker(BLOCKER, ctx([{ id: 'TK-7', status: 'review' }]))
    expect(d.label).toBe('任务 TK-7 有未发送的留言草稿（留言已关闭）')
    expect(d.target).toEqual({ kind: 'detail', ref: 'TK-7' })
    expect(d.focusKey).toBe('task-comment:TK-7')
    expect(d.orphanDraftId).toBeUndefined()
  })
  it('任务仍开放：照旧', () => {
    expect(describeBlocker(BLOCKER, ctx([{ id: 'TK-7', status: 'in_progress' }])).label).toBe('任务 TK-7 里未发送的留言')
  })
  it('对象已不存在：标孤儿，可直接清除；看板未加载完不判定', () => {
    expect(describeBlocker(BLOCKER, ctx([])).orphanDraftId).toBe(KEY)
    expect(describeBlocker('discussion-draft:D-9', ctx([])).orphanDraftId).toBe('D-9')
    expect(describeBlocker('discussion-draft:D-9', ctx([], [{ id: 'D-9' }])).orphanDraftId).toBeUndefined()
    expect(describeBlocker(BLOCKER, ctx([], [], false)).orphanDraftId).toBeUndefined()
  })
})
