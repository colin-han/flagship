import { useEffect } from 'react'
import { useStore } from './store'

/**
 * 登记"此输入框有未提交内容或进行中的提交"：active 为 true 期间，app 的自动重启会等待。
 * 组件卸载时自动撤销。key 在窗口内唯一（如 main-entry、discussion:D-1、worker-form）。
 * 返回要展开到输入框（或其外层容器）上的属性：造成阻塞时 `.app[data-restart-gate=blocked]` 下会显示橙色外框。
 */
export function useRestartBlocker(key: string, active: boolean): { 'data-restart-blocking'?: 'true'; 'data-blocker-key'?: string } {
  const set = useStore((s) => s.setRestartBlocker)
  useEffect(() => {
    set(key, active)
    return () => set(key, false)
  }, [key, active, set])
  return active ? { 'data-restart-blocking': 'true', 'data-blocker-key': key } : {}
}

/** 阻塞输入框被定位时的短暂高亮时长。 */
const FLASH_MS = 1200

/**
 * 聚焦某个已登记阻塞的输入框：登记键对应的元素本身是输入框就聚焦它，否则聚焦其内部第一个输入框；
 * 光标放到文本末尾，滚动到可见并闪一下橙框。没有可聚焦的输入框（只是"保存中"）返回 false。
 */
export function focusBlocker(key: string, root: ParentNode = document): boolean {
  const host = root.querySelector<HTMLElement>(`[data-blocker-key="${CSS.escape(key)}"]`)
  if (!host) return false
  const field = host.matches('textarea, input, select') ? host : (host.querySelector<HTMLElement>('[data-blocker-focus]') ?? host.querySelector<HTMLElement>('textarea, input:not([type=hidden]), select'))
  if (!field) return false
  field.scrollIntoView({ block: 'nearest' })
  field.focus()
  if (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && /^(text|search|url|tel|password|email)?$/.test(field.type))) {
    const end = field.value.length
    field.setSelectionRange(end, end)
  }
  field.classList.add('blocker-flash')
  setTimeout(() => field.classList.remove('blocker-flash'), FLASH_MS)
  return true
}

/** 打开视图后等输入框挂载再聚焦：最多重试几帧（视图切换 / 面板渲染是异步的）。 */
export function focusBlockerWhenReady(key: string, attempts = 12): void {
  const tryOnce = (left: number): void => {
    if (focusBlocker(key) || left <= 0) return
    requestAnimationFrame(() => tryOnce(left - 1))
  }
  requestAnimationFrame(() => tryOnce(attempts))
}
