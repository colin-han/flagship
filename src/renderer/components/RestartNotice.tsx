import { useEffect, useState } from 'react'
import { gateNotice } from '@shared/restartGate'
import { useStore } from '../store'
import { blockerIndex, describeBlocker, openBlocker } from '../updateLogic'
import { focusBlockerWhenReady } from '../useRestartBlocker'

/**
 * 窗口右上角的重启提示（每个窗口都显示，fixed 定位，不遮挡输入框）：
 * blocked：新版本已就绪，列出本窗口里造成阻塞的输入框（可点击定位）；countdown：秒数递减 + 立即重启。
 * 用户继续输入时 main 会把状态切回 blocked。两种状态都有「取消」：取消本次自动重启 / 刷新（TK-444），
 * 新版本保持待手动重启，顶部横幅仍有「立即重启 / 立即刷新」。
 */
export function RestartNotice(): React.JSX.Element | null {
  const view = useStore((s) => s.restartGate)
  const blockers = useStore((s) => s.restartBlockers)
  const relaunch = useStore((s) => s.relaunchApp)
  const cancel = useStore((s) => s.cancelAutoRestart)
  const select = useStore((s) => s.select)
  const openDetail = useStore((s) => s.openDetail)
  const openSettings = useStore((s) => s.openSettings)
  const openNewProject = useStore((s) => s.openNewProject)
  const switchProject = useStore((s) => s.switchProject)
  const tasks = useStore((s) => s.tasks)
  const discussions = useStore((s) => s.discussions)
  const boardLoaded = useStore((s) => s.boardLoaded)
  const drafts = useStore((s) => s.drafts)
  const setDraft = useStore((s) => s.setDraft)
  const clearDetailImages = useStore((s) => s.clearDetailImages)
  const [clicks, setClicks] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const counting = view.gate.kind === 'countdown'
  useEffect(() => {
    if (!counting) return
    // 立即校准一次（异步，避免在 effect 里同步 setState），之后每 250ms 刷新。
    const first = setTimeout(() => setNow(Date.now()), 0)
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [counting])

  const notice = gateNotice(view, now)
  if (!notice) return null
  const blocked = view.gate.kind === 'blocked'
  const ctx = { loaded: boardLoaded, tasks, discussions }
  const items = blocked ? [...blockers].map((key) => ({ key, ...describeBlocker(key, ctx) })) : []
  const clearOrphan = (draftId: string): void => {
    setDraft(draftId, '')
    clearDetailImages(draftId)
  }

  const locate = (key: string): void => {
    const focusKey = openBlocker(key, {
      selectMain: (slug) => {
        if (slug !== undefined && slug !== useStore.getState().currentSlug) void switchProject(slug)
        select('main')
      },
      openDetail,
      openSettings,
      openNewProject
    })
    if (focusKey) focusBlockerWhenReady(focusKey)
  }
  const locateNext = (): void => {
    const idx = blockerIndex(clicks, items.length)
    if (idx < 0) return
    setClicks(idx + 1)
    locate((items[idx] as { key: string }).key)
  }

  return (
    <div
      className={`restart-notice${items.length > 0 ? ' clickable' : ''}`}
      role={items.length > 0 ? 'button' : 'status'}
      tabIndex={items.length > 0 ? 0 : undefined}
      data-testid="restart-notice"
      title={items.length > 0 ? '点击定位到阻塞的输入框' : undefined}
      onClick={items.length > 0 ? locateNext : undefined}
      onKeyDown={items.length > 0 ? (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), locateNext()) : undefined}
    >
      <div>
        {notice.text}
        {items.length > 0 ? `（${items.length > 1 ? `共 ${items.length} 处，` : ''}点击定位）` : ''}
      </div>
      {items.length > 0 ? (
        <ul>
          {items.map((i) => (
            <li key={i.key}>
              <button
                type="button"
                className="link-button"
                onClick={(e) => {
                  e.stopPropagation()
                  locate(i.key)
                }}
              >
                {i.label}
              </button>
              {i.orphanDraftId !== undefined ? (
                <>
                  <span className="restart-draft-preview" data-testid="orphan-draft-preview">
                    「{(drafts[i.orphanDraftId] ?? '').replace(/\s+/g, ' ').slice(0, 40)}」
                  </span>
                  <button
                    type="button"
                    className="btn small"
                    data-testid="orphan-draft-clear"
                    onClick={(e) => {
                      e.stopPropagation()
                      clearOrphan(i.orphanDraftId as string)
                    }}
                  >
                    清除
                  </button>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="restart-notice-actions">
        {notice.countdown ? (
          <button
            type="button"
            className="btn small primary"
            onClick={(e) => {
              e.stopPropagation()
              void relaunch()
            }}
          >
            {view.hot ? '立即刷新' : '立即重启'}
          </button>
        ) : null}
        <button
          type="button"
          className="btn small"
          data-testid="restart-cancel"
          onClick={(e) => {
            e.stopPropagation()
            void cancel()
          }}
        >
          取消
        </button>
      </div>
    </div>
  )
}
