/** 舞台：把某一拍的数据装进真实界面，并把界面停到剧本指定的位置。 */
import { createRoot, type Root } from 'react-dom/client'
import { App } from '../../src/renderer/App'
import { useArchiveRequests } from '../../src/renderer/archiveRequests'
import { useResources } from '../../src/renderer/resourceStore'
import { useStore } from '../../src/renderer/store'
import { resetFeeds } from '../../src/renderer/timelineFeed'
import { fake, resetStorage, setDemoNow } from './environment'
import type { DemoFrame } from './state'
import type { DemoTarget, TypingTarget } from './types'

const FADE_MS = 220
/** 高亮框比目标大一圈，不压住边上的文字 */
const RING_GAP = 4
const INPUTS: Record<TypingTarget, string> = {
  composer: '.composer textarea',
  setup: '[data-testid="setup-input"]',
  detail: '[data-testid="detail-drawer"] .drawer-reply textarea',
  form: '[data-testid="detail-drawer"] .dform-note',
  'form-other': '[data-testid="detail-drawer"] .dform-other-row:has(:checked) .dform-other'
}

/** 让出一次宏任务。不用 setTimeout：页面在后台标签页时它会被拖慢到 1 秒。 */
const tick = (): Promise<void> =>
  new Promise((resolve) => {
    const ch = new MessageChannel()
    ch.port1.onmessage = () => {
      ch.port1.close()
      resolve()
    }
    ch.port2.postMessage(null)
  })

const targetsOf = (t: DemoTarget | DemoTarget[] | undefined): DemoTarget[] => (t === undefined ? [] : Array.isArray(t) ? t : [t])

/** 像用户输入一样改输入框的值，React 才会收到 input 事件。 */
function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

export class Stage {
  private root: Root | null = null
  private host: HTMLElement | null = null
  private generation = 0

  constructor(
    private readonly container: HTMLElement,
    private readonly prefs: Readonly<Record<string, string>> = {}
  ) {}

  /**
   * 显示一拍。每次都重置全部界面状态并重新装载，画面只取决于 frame，与之前看过什么、点过什么无关。
   * 装载期间盖着上一个画面的静态副本，完成后淡出，观众看不到中间过程。返回 false 表示已被更新的一次 show 取代。
   */
  async show(frame: DemoFrame, opts: { fade: boolean }): Promise<boolean> {
    const mine = ++this.generation
    const stale = (): boolean => mine !== this.generation
    const cover = this.coverWithCopy()
    this.root?.unmount()
    this.host?.remove()

    fake.load(frame)
    resetFeeds()
    setDemoNow(frame.world.now)
    resetStorage(this.prefs)
    for (const store of [useStore, useResources, useArchiveRequests]) (store as { setState(s: unknown, replace: true): void }).setState(store.getInitialState(), true)

    this.host = document.createElement('div')
    this.host.className = 'demo-app'
    this.container.prepend(this.host)
    // 与 app 不同，不用 StrictMode：它只在开发时有意义，会让装载多做一遍
    this.root = createRoot(this.host)
    this.root.render(<App />)
    await this.settle()
    if (stale()) return false
    await this.applyUi(frame, stale)
    if (stale()) return false

    for (const target of frame.action.click ?? []) {
      const el = this.find(target)
      if (el instanceof HTMLElement) el.click()
      else this.reportMissing(frame, target)
      await this.settle()
      if (stale()) return false
    }
    if (frame.action.typing) this.type(frame.action.typing.into, frame.action.typing.text)
    await this.settle()
    if (stale()) return false
    // 界面会自动聚焦输入框；观众没点进去之前，← → 应该用来翻步
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    // 打字内容为空 = 只把光标放进输入框，停在那里闪烁
    if (frame.action.typing?.text === '') this.input(frame.action.typing.into)?.focus({ preventScroll: true })
    this.scroll(frame)
    await cover.remove(opts.fade)
    return !stale()
  }

  /** 把输入框的内容设为 text（打字效果逐次调用）。 */
  type(into: TypingTarget, text: string): void {
    const el = this.input(into)
    if (!el) {
      console.error(`[demo] 当前画面里没有输入框 ${into}`)
      return
    }
    // 逐字出现之前光标停在框里；开始打字后移开，结束时与直接跳到这一拍的画面相同
    if (text !== '') el.blur()
    setInputValue(el, text)
    el.scrollTop = el.scrollHeight
  }

  private input(into: TypingTarget): HTMLInputElement | HTMLTextAreaElement | null {
    return this.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`.demo-app :is(${INPUTS[into]})`)
  }

  /** 高亮区域当前的位置（相对窗口）；找不到的忽略。 */
  highlightRects(frame: DemoFrame): DOMRect[] {
    return targetsOf(frame.action.highlight).flatMap((t) => {
      const el = this.find(t)
      if (!el) return []
      const r = el.getBoundingClientRect()
      const box = this.visibleBox(el)
      const left = Math.max(r.left - RING_GAP, box.left)
      const top = Math.max(r.top - RING_GAP, box.top)
      const width = Math.min(r.right + RING_GAP, box.right) - left
      const height = Math.min(r.bottom + RING_GAP, box.bottom) - top
      return width > 0 && height > 0 ? [new DOMRect(left, top, width, height)] : []
    })
  }

  /** 目标可能露出来的范围：舞台与各层滚动容器的交集。长内容滚到容器外的部分不画框，免得压住旁边的区域。 */
  private visibleBox(el: Element): { left: number; top: number; right: number; bottom: number } {
    let { left, top, right, bottom } = this.container.getBoundingClientRect()
    for (let p = el.parentElement; p && p !== this.container; p = p.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(p)
      if (overflowX === 'visible' && overflowY === 'visible') continue
      const b = p.getBoundingClientRect()
      left = Math.max(left, b.left - RING_GAP)
      top = Math.max(top, b.top - RING_GAP)
      right = Math.min(right, b.right + RING_GAP)
      bottom = Math.min(bottom, b.bottom + RING_GAP)
    }
    return { left, top, right, bottom }
  }

  private find(t: DemoTarget): Element | undefined {
    const { selector, text } = typeof t === 'string' ? { selector: t, text: undefined } : t
    return [...(this.host?.querySelectorAll(selector) ?? [])].find((el) => text === undefined || (el.textContent ?? '').includes(text))
  }

  /** 剧本写的目标不在画面里：多半是界面改了选择器，需要改剧本 */
  private reportMissing(frame: DemoFrame, target: DemoTarget): void {
    console.error(`[demo] ${frame.code} 第 ${frame.beat} 拍：画面里找不到 ${JSON.stringify(target)}`)
  }

  private scroll(frame: DemoFrame): void {
    const target = frame.action.scrollTo ?? targetsOf(frame.action.highlight)[0]
    if (target === undefined) return
    const el = this.find(target)
    if (!el) return this.reportMissing(frame, target)
    el.scrollIntoView({ block: (typeof target === 'string' ? undefined : target.block) ?? 'nearest', behavior: 'instant' })
  }

  private async applyUi({ ui, world }: DemoFrame, stale: () => boolean): Promise<void> {
    const st = useStore.getState()
    if (ui.view === 'setup-pick' || ui.view === 'setup') {
      st.openNewProject()
      await this.settle()
      const input = this.host?.querySelector<HTMLInputElement>('[data-testid="setup-repo-input"]')
      if (stale() || !input) return
      setInputValue(input, world.setup.repo)
      await this.settle()
      if (ui.view === 'setup' && !stale()) this.host?.querySelector<HTMLButtonElement>('[data-testid="setup-start"]')?.click()
    } else if (ui.view === 'project') {
      if (ui.pinned) st.setDetailPinned(true)
      if (ui.detail !== null) st.openDetail(ui.detail)
    }
    await this.settle()
  }

  /** 等界面不再请求数据、React 也渲染完。 */
  private async settle(): Promise<void> {
    let quiet = 0
    for (let i = 0; quiet < 6 && i < 500; i++) {
      const before = fake.calls()
      await tick()
      quiet = fake.calls() === before ? quiet + 1 : 0
    }
  }

  /** 用上一个画面的静态副本盖住舞台。 */
  private coverWithCopy(): { remove(fade: boolean): Promise<void> } {
    this.container.querySelectorAll('.demo-cover').forEach((el) => el.remove())
    if (!this.host) return { remove: async () => undefined }
    const cover = this.host.cloneNode(true) as HTMLElement
    cover.className = 'demo-app demo-cover'
    cover.inert = true
    // 副本不能被选择器找到（App 会按 data-testid / id 查元素）
    const from = this.host.querySelectorAll('*')
    const scrolled: Array<[Element, number, number]> = []
    cover.querySelectorAll('*').forEach((el, i) => {
      const src = from[i]
      if (src && (src.scrollTop || src.scrollLeft)) scrolled.push([el, src.scrollTop, src.scrollLeft])
      el.removeAttribute('data-testid')
      el.removeAttribute('name')
    })
    this.container.append(cover)
    for (const [el, top, left] of scrolled) {
      el.scrollTop = top
      el.scrollLeft = left
    }
    return {
      remove: async (fade) => {
        if (fade) await cover.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADE_MS, easing: 'ease-out' }).finished.catch(() => undefined)
        cover.remove()
      }
    }
  }
}
