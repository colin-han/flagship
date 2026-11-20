import { describe, expect, it } from 'vitest'
import {
  dropMissingImages,
  EMPTY_MAIN_DRAFT,
  isEmptyDraft,
  loadDraft,
  mainDraftKey,
  parseDraft,
  persistDraft,
  serializeDraft,
  withMainDraftBlockers,
  type MainDraft
} from '../../src/renderer/mainDraft'
import { removePlaceholder } from '../../src/renderer/composerLogic'

const draft = (over: Partial<MainDraft> = {}): MainDraft => ({ text: '看这个 [Image #1] 和 [Image #2]', caret: 5, issued: 2, images: [{ n: 1, path: '/d/a.png', mime: 'image/png', url: 'blob:x' }, { n: 2, path: '/d/b.png', mime: 'image/png', url: 'blob:y' }], ...over })

const memory = (init: Record<string, string> = {}) => {
  const data = { ...init }
  return { data, getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v), removeItem: (k: string) => void delete data[k] }
}

describe('草稿序列化', () => {
  it('只存路径、编号、文本、光标和已发编号（缩略图地址不存）；解析后图片缩略图为空串等待加载', () => {
    const raw = serializeDraft(draft())
    expect(raw).not.toContain('blob:')
    expect(parseDraft(raw)).toEqual({
      text: '看这个 [Image #1] 和 [Image #2]',
      caret: 5,
      issued: 2,
      images: [{ n: 1, path: '/d/a.png', mime: 'image/png', url: '' }, { n: 2, path: '/d/b.png', mime: 'image/png', url: '' }]
    })
  })

  it('损坏 / 格式不对返回 null；坏的图片记录被丢弃；光标越界收回；issued 不小于最大图片编号', () => {
    expect(parseDraft(null)).toBeNull()
    expect(parseDraft('{not json')).toBeNull()
    expect(parseDraft('[]')).toBeNull()
    expect(parseDraft('{"text":5}')).toBeNull()
    const d = parseDraft(JSON.stringify({ text: 'abc', caret: 99, issued: 0, images: [{ n: 3, path: '/p.png', mime: 'image/png' }, { n: 0, path: '/p', mime: 'm' }, { path: 'x' }, 7] }))
    expect(d).toEqual({ text: 'abc', caret: 3, issued: 3, images: [{ n: 3, path: '/p.png', mime: 'image/png', url: '' }] })
  })
})

describe('持久化（mock storage）', () => {
  it('写入后可读回（重启后恢复）；键按项目区分', () => {
    const s = memory()
    persistDraft(s, 'alpha', draft())
    persistDraft(s, 'beta', draft({ text: '另一个项目', images: [], issued: 0 }))
    expect(Object.keys(s.data).sort()).toEqual([mainDraftKey('alpha'), mainDraftKey('beta')])
    expect(mainDraftKey('alpha')).toBe('flagship.draft.main.alpha')
    expect(loadDraft(s, 'alpha')?.text).toBe('看这个 [Image #1] 和 [Image #2]')
    expect(loadDraft(s, 'beta')?.text).toBe('另一个项目')
    expect(loadDraft(s, 'gamma')).toBeNull()
  })

  it('空草稿（没有文字也没有图片）删除该键；只有空白也算空', () => {
    const s = memory()
    persistDraft(s, 'alpha', draft())
    persistDraft(s, 'alpha', draft({ text: '  \n', images: [] }))
    expect(s.data).toEqual({})
    expect(isEmptyDraft(undefined)).toBe(true)
    expect(isEmptyDraft(EMPTY_MAIN_DRAFT)).toBe(true)
    expect(isEmptyDraft({ ...EMPTY_MAIN_DRAFT, images: [{ n: 1, path: '/p', mime: 'image/png', url: '' }] })).toBe(false)
  })

  it('存储不可用（抛错）时读写都不崩溃', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
      removeItem: () => {
        throw new Error('denied')
      }
    }
    expect(() => persistDraft(broken, 'alpha', draft())).not.toThrow()
    expect(() => persistDraft(broken, 'alpha', undefined)).not.toThrow()
    expect(loadDraft(broken, 'alpha')).toBeNull()
  })
})

describe('未提交内容登记', () => {
  it('每个有内容的项目草稿登记一项，空的不登记；其他登记保持不变；无变化返回同一个 Set', () => {
    const base = new Set(['main-entry', 'discussion-draft:D-1'])
    const r = withMainDraftBlockers(base, { alpha: draft(), beta: EMPTY_MAIN_DRAFT })
    expect([...r].sort()).toEqual(['discussion-draft:D-1', 'main-draft:alpha', 'main-entry'])
    expect(withMainDraftBlockers(r, { alpha: draft() })).toBe(r)
    expect([...withMainDraftBlockers(r, {})].sort()).toEqual(['discussion-draft:D-1', 'main-entry'])
  })
})

describe('恢复后的附件检查', () => {
  it('文件已不存在的图片移除，连同文本里的占位符；其余保留', () => {
    const { draft: d, removed } = dropMissingImages(draft(), new Map([[1, true], [2, false]]), removePlaceholder)
    expect(removed).toEqual([2])
    expect(d.images.map((i) => i.n)).toEqual([1])
    expect(d.text).toBe('看这个 [Image #1] 和')
  })
  it('都存在（或探测结果缺失）时原样返回同一个对象', () => {
    const d = draft()
    expect(dropMissingImages(d, new Map([[1, true], [2, true]]), removePlaceholder).draft).toBe(d)
    expect(dropMissingImages(d, new Map(), removePlaceholder).removed).toEqual([])
  })
})

describe('引用回复草稿（TK-147）', () => {
  const reply = { seq: 5, actor: 'p-architect', ts: '2026-11-18T08:30:00Z', excerpt: '汇报', kind: 'message_to_user' }
  it('reply 随草稿序列化与恢复；只有引用没有文字也算非空草稿', () => {
    const d = { ...EMPTY_MAIN_DRAFT, reply }
    expect(isEmptyDraft(d)).toBe(false)
    expect(parseDraft(serializeDraft(d))?.reply).toEqual(reply)
    expect(parseDraft(serializeDraft({ ...d, text: '追问' }))).toMatchObject({ text: '追问', reply })
  })
  it('损坏的 reply 被忽略；没有 reply 的旧草稿照常恢复', () => {
    expect(parseDraft('{"text":"a","reply":{"seq":"x"}}')?.reply).toBeUndefined()
    expect(parseDraft('{"text":"a"}')).toMatchObject({ text: 'a' })
  })
})

describe('草稿里的目标对象（TK-230）', () => {
  const target = { kind: 'discussion', id: 'D-36', title: '主入口 @' } as const
  it('只有目标对象也不是空草稿，序列化后可恢复', () => {
    const d: MainDraft = { ...EMPTY_MAIN_DRAFT, target }
    expect(isEmptyDraft(d)).toBe(false)
    expect(parseDraft(serializeDraft(d))?.target).toEqual(target)
  })
  it('编号与类型不符 / 缺字段的目标被丢弃', () => {
    expect(parseDraft(JSON.stringify({ text: 'x', target: { kind: 'task', id: 'D-1', title: 't' } }))?.target).toBeUndefined()
    expect(parseDraft(JSON.stringify({ text: 'x', target: { kind: 'task', id: 'TK-1' } }))?.target).toBeUndefined()
  })
})
