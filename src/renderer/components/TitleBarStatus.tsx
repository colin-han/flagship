import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useResources } from '../resourceStore'
import { statusBarView } from '../resourceLogic'
import { useStore } from '../store'
import { buildBadges, fitBadges, type BadgeId, type StatusBadge, type StatusScope } from '../titleStatusLogic'
import { useNow } from '../useNow'
import { AppLocationBanner } from './AppLocationBanner'
import { OverloadBanner } from './OverloadBanner'
import { ReleaseBanner } from './ReleaseBanner'
import { ResourceStatusPanel } from './ResourceStatusPanel'
import { SigningBanner } from './SigningBanner'
import { UpdateBanner } from './UpdateBanner'

const PANELS: Record<BadgeId, () => React.JSX.Element | null> = {
  resource: ResourceStatusPanel,
  update: UpdateBanner,
  release: ReleaseBanner,
  overload: OverloadBanner,
  location: AppLocationBanner,
  signing: SigningBanner
}

const TONE_ICON: Record<StatusBadge['tone'], string> = { info: '●', warn: '▲', error: '✕' }

/** 浮层：当前打开的徽标（或「⋯ N」合并项）的完整内容与全部操作；点外面 / Esc 关闭。 */
function Popover({ ids, onClose }: { ids: BadgeId[]; onClose: () => void }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node
      if (ref.current?.contains(t)) return
      // 点在徽标上由徽标自己切换，不在这里先关一次（否则点同一个徽标会关了又开）
      if (t instanceof Element && t.closest('[data-badge]')) return
      onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])
  return (
    <div
      ref={ref}
      className="titlebar-popover"
      data-testid="titlebar-popover"
      onClick={(e) => {
        // 点了带 data-popover-close 的按钮（如「查看」会打开设置页）：操作后收起浮层
        if (e.target instanceof Element && e.target.closest('[data-popover-close]')) onClose()
      }}
    >
      {ids.map((id) => {
        const Panel = PANELS[id]
        return (
          <div key={id} className="titlebar-popover-item" data-panel={id}>
            <Panel />
          </div>
        )
      })}
    </div>
  )
}

/**
 * 标题栏右侧的状态徽标组（TK-498）：资源占用、更新、发布、系统负载、签名、非正式位置，
 * 单行紧凑显示，点击展开浮层看完整内容与操作；放不下的合并成「⋯ N」。没有任何提示时不渲染（标题栏与以前一致）。
 * scope='app'（成本 / 总览窗口）不含项目发布状态。
 */
export function TitleBarStatus({ scope }: { scope: StatusScope }): React.JSX.Element {
  const update = useStore((s) => s.updateState)
  const release = useStore((s) => s.releaseState)
  const load = useStore((s) => s.systemLoad)
  const signing = useStore((s) => s.signing)
  const location = useStore((s) => s.appLocation)
  const snapshot = useResources((s) => s.snapshot)
  const now = useNow(15_000)
  const resource = statusBarView(snapshot, now)
  const badges = buildBadges({ scope, update, release, resource, resourceSnapshot: snapshot, load, signing, location, now })

  const slotRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = slotRef.current
    if (!el) return
    setWidth(el.clientWidth)
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const { visible, overflow } = fitBadges(badges, width)

  const [open, setOpen] = useState<BadgeId | 'more' | null>(null)
  const close = (): void => setOpen(null)
  const toggle = (id: BadgeId | 'more'): void => setOpen((cur) => (cur === id ? null : id))
  // 打开的徽标已消失（状态恢复正常）或已合并进「⋯」：关掉浮层
  const openIds: BadgeId[] = open === 'more' ? overflow.map((b) => b.id) : open && visible.some((b) => b.id === open) ? [open] : []

  return (
    <div className="titlebar-status-slot" ref={slotRef}>
      {badges.length > 0 ? (
        <div className="titlebar-status" data-testid="titlebar-status">
          {visible.map((b) => (
            <button
              key={b.id}
              type="button"
              className="titlebar-badge"
              data-badge={b.id}
              data-testid={`titlebar-badge-${b.id}`}
              data-tone={b.tone}
              aria-expanded={open === b.id}
              onClick={() => toggle(b.id)}
              title={b.text}
            >
              <span className="titlebar-badge-icon" aria-hidden="true">
                {TONE_ICON[b.tone]}
              </span>
              <span className="titlebar-badge-text">{b.text}</span>
            </button>
          ))}
          {overflow.length > 0 ? (
            <button
              type="button"
              className="titlebar-badge titlebar-badge-more"
              data-badge="more"
              data-testid="titlebar-badge-more"
              data-tone={overflow.some((b) => b.tone === 'error') ? 'error' : overflow.some((b) => b.tone === 'warn') ? 'warn' : 'info'}
              aria-expanded={open === 'more'}
              onClick={() => toggle('more')}
              title={overflow.map((b) => b.text).join('、')}
            >
              ⋯ {overflow.length}
            </button>
          ) : null}
          {openIds.length > 0 ? <Popover ids={openIds} onClose={close} /> : null}
        </div>
      ) : null}
    </div>
  )
}
