import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mainDraftKey, PERSIST_DEBOUNCE_MS } from '../../src/renderer/mainDraft'

function memoryStorage(): Storage & { data: Record<string, string> } {
  const data: Record<string, string> = {}
  return {
    data,
    get length() {
      return Object.keys(data).length
    },
    key: (i: number) => Object.keys(data)[i] ?? null,
    getItem: (k: string) => data[k] ?? null,
    setItem: (k: string, v: string) => void (data[k] = v),
    removeItem: (k: string) => void delete data[k],
    clear: () => Object.keys(data).forEach((k) => delete data[k])
  }
}

let storage: ReturnType<typeof memoryStorage>
beforeEach(() => {
  vi.useFakeTimers()
  storage = memoryStorage()
  vi.stubGlobal('localStorage', storage)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetModules()
})

/** 每个用例用全新的 store（模拟"重启 app"：重新加载模块，内存清空，只剩 localStorage）。 */
async function freshStore() {
  vi.resetModules()
  return (await import('../../src/renderer/store')).useStore
}

describe('主入口草稿 store（TK-68）', () => {
  it('输入实时写回 store：切换页面（卸载 / 重新挂载）后恢复文本、光标与图片', async () => {
    const store = await freshStore()
    store.getState().patchMainDraft('alpha', { text: '先写一半', caret: 4 })
    store.getState().patchMainDraft('alpha', { images: [{ n: 1, path: '/d/a.png', mime: 'image/png', url: 'blob:1' }], issued: 1 })
    // "切到会话终端再切回"：组件卸载后重新挂载，读到的是同一份 store 草稿
    const d = store.getState().mainDrafts['alpha']
    expect(d).toMatchObject({ text: '先写一半', caret: 4, issued: 1 })
    expect(d.images).toHaveLength(1)
    expect(store.getState().loadMainDraft('alpha')).toBe(d) // 内存里已有就不动
  })

  it('防抖约 500ms 写入 localStorage；连续输入只写最后一次；重启后恢复', async () => {
    const store = await freshStore()
    store.getState().patchMainDraft('alpha', { text: 'a' })
    store.getState().patchMainDraft('alpha', { text: 'ab' })
    expect(storage.data[mainDraftKey('alpha')]).toBeUndefined()
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS - 1)
    expect(storage.data[mainDraftKey('alpha')]).toBeUndefined()
    store.getState().patchMainDraft('alpha', { text: 'abc', caret: 3 })
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS - 1)
    expect(storage.data[mainDraftKey('alpha')]).toBeUndefined() // 防抖被新输入推迟
    vi.advanceTimersByTime(1)
    expect(JSON.parse(storage.data[mainDraftKey('alpha')])).toMatchObject({ text: 'abc', caret: 3 })

    // 重启 app：新的 store（内存为空），从 localStorage 恢复
    const restarted = await freshStore()
    expect(restarted.getState().mainDrafts['alpha']).toBeUndefined()
    expect(restarted.getState().loadMainDraft('alpha')).toMatchObject({ text: 'abc', caret: 3 })
    expect(restarted.getState().mainDrafts['alpha'].text).toBe('abc')
  })

  it('flushMainDrafts：窗口关闭 / 重启前立即写出防抖中的草稿', async () => {
    const store = await freshStore()
    store.getState().patchMainDraft('alpha', { text: '没来得及防抖' })
    expect(storage.data[mainDraftKey('alpha')]).toBeUndefined()
    store.getState().flushMainDrafts()
    expect(JSON.parse(storage.data[mainDraftKey('alpha')]).text).toBe('没来得及防抖')
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS * 2) // 之后不会重复写出
    expect(Object.keys(storage.data)).toEqual([mainDraftKey('alpha')])
  })

  it('发送成功清空：store 与 localStorage 都删除（含防抖中的待写），其他项目不受影响', async () => {
    const store = await freshStore()
    store.getState().patchMainDraft('alpha', { text: '要发的' })
    store.getState().patchMainDraft('beta', { text: '别的项目' })
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS)
    store.getState().patchMainDraft('alpha', { text: '要发的（又改了）' }) // 防抖中
    store.getState().clearMainDraft('alpha')
    expect(store.getState().mainDrafts['alpha']).toBeUndefined()
    expect(storage.data[mainDraftKey('alpha')]).toBeUndefined()
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS * 2)
    expect(storage.data[mainDraftKey('alpha')]).toBeUndefined() // 待写的被取消，不会把旧内容写回
    expect(store.getState().mainDrafts['beta'].text).toBe('别的项目')
    expect(JSON.parse(storage.data[mainDraftKey('beta')]).text).toBe('别的项目')
  })

  it('发送失败：不清空，草稿原样保留（组件只在发送成功后才调用 clearMainDraft）', async () => {
    const store = await freshStore()
    store.getState().patchMainDraft('alpha', { text: '发送会失败' })
    // 发送失败 = 没有调用 clearMainDraft：草稿还在 store，并且仍会被持久化
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS)
    expect(store.getState().mainDrafts['alpha'].text).toBe('发送会失败')
    expect(JSON.parse(storage.data[mainDraftKey('alpha')]).text).toBe('发送会失败')
  })

  it('多窗口 / 多项目：草稿按项目区分，互不影响', async () => {
    const store = await freshStore()
    store.getState().patchMainDraft('alpha', { text: 'A' })
    store.getState().patchMainDraft('beta', { text: 'B' })
    expect(store.getState().mainDrafts['alpha'].text).toBe('A')
    expect(store.getState().mainDrafts['beta'].text).toBe('B')
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS)
    expect(Object.keys(storage.data).sort()).toEqual([mainDraftKey('alpha'), mainDraftKey('beta')])
  })

  it('有草稿就计入"未提交内容"（即使不在主入口页面）：登记 main-draft:<slug>，清空后撤销', async () => {
    const store = await freshStore()
    expect(store.getState().restartBlockers.has('main-draft:alpha')).toBe(false)
    store.getState().patchMainDraft('alpha', { text: '没发的' })
    expect(store.getState().restartBlockers.has('main-draft:alpha')).toBe(true)
    store.getState().patchMainDraft('alpha', { text: '   ' })
    expect(store.getState().restartBlockers.has('main-draft:alpha')).toBe(false)
    store.getState().patchMainDraft('alpha', { images: [{ n: 1, path: '/p.png', mime: 'image/png', url: '' }], issued: 1 })
    expect(store.getState().restartBlockers.has('main-draft:alpha')).toBe(true) // 只有图片也算
    store.getState().clearMainDraft('alpha')
    expect(store.getState().restartBlockers.has('main-draft:alpha')).toBe(false)
  })

  it('从 localStorage 载入时也登记阻塞；损坏的内容被忽略', async () => {
    storage.setItem(mainDraftKey('alpha'), JSON.stringify({ text: '上次没发', caret: 2, issued: 0, images: [] }))
    storage.setItem(mainDraftKey('beta'), '{broken')
    const store = await freshStore()
    expect(store.getState().loadMainDraft('alpha')?.text).toBe('上次没发')
    expect(store.getState().restartBlockers.has('main-draft:alpha')).toBe(true)
    expect(store.getState().loadMainDraft('beta')).toBeUndefined()
    expect(store.getState().restartBlockers.has('main-draft:beta')).toBe(false)
  })
})
