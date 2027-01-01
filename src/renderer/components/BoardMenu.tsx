import { useCallback, useMemo, useRef, useState } from 'react'
import { useStore } from '../store'
import { type BoardMenuAction, type BoardMenuItem } from '../boardMenu'
import { PopMenu, type PopMenuItem } from './PopMenu'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * 详情面板 / 右栏行的右键菜单（TK-302）：与主入口消息菜单同一套 PopMenu。
 * 选中了文字时交给原生编辑菜单（拷贝 / 全选），输入控件里同样交给原生菜单；其余弹出本菜单。
 * extra 处理 quote / history 这类需要组件自己上下文的动作。
 */
export function useBoardMenu(
  build: () => BoardMenuItem[],
  extra?: (a: BoardMenuAction) => boolean
): { onContextMenu(e: React.MouseEvent): void; onMouseDownCapture(e: React.MouseEvent): void; menu: React.JSX.Element | null } {
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null)
  const close = useCallback(() => setAnchor(null), [])
  const hadSelection = useRef(false)
  const openDetail = useStore((s) => s.openDetail)
  const setPinned = useStore((s) => s.setDiscussionPinned)
  const refreshBoard = useStore((s) => s.refreshBoard)
  const reportError = useStore((s) => s.reportError)
  const onMouseDownCapture = (e: React.MouseEvent): void => {
    if (e.button === 2) hadSelection.current = (window.getSelection()?.toString().trim() ?? '') !== ''
  }
  const onContextMenu = (e: React.MouseEvent): void => {
    if (hadSelection.current) return
    if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return
    e.preventDefault()
    e.stopPropagation() // 嵌套时只弹最内层的菜单
    window.getSelection()?.removeAllRanges()
    setAnchor({ x: e.clientX, y: e.clientY })
  }
  const run = (a: BoardMenuAction): void => {
    if (extra?.(a)) return
    switch (a.type) {
      case 'copy':
        navigator.clipboard.writeText(a.text).catch((err: unknown) => reportError(`拷贝失败：${errMsg(err)}`))
        return
      case 'open':
        return openDetail(a.ref)
      case 'pin':
        return void setPinned(a.id, a.pinned)
      case 'set-status':
        window.flagship
          .setDiscussionStatus(a.id, a.status)
          .then(() => refreshBoard())
          .catch((err: unknown) => reportError(`修改状态失败：${errMsg(err)}`))
        return
      case 'mark-read':
        // 正打开着的话题会被自动标为已读：标为未读时先收起详情，否则立刻又变回已读
        if (!a.read && useStore.getState().detailRef === a.id) useStore.getState().closeDetail()
        window.flagship[a.read ? 'discussionMarkRead' : 'discussionMarkUnread'](a.id).catch((err: unknown) => reportError(`标记${a.read ? '已读' : '未读'}失败：${errMsg(err)}`))
        return
      case 'start-now':
        // 需要确认或不能跳过时打开详情，由那里的等待说明继续
        window.flagship
          .startTaskNow(a.id, [])
          .then((r) => (r.status === 'started' ? refreshBoard() : openDetail(a.id)))
          .catch((err: unknown) => reportError(`「现在就做」失败：${errMsg(err)}`))
        return
      case 'quote':
      case 'history':
        return
    }
  }
  const items = useMemo<PopMenuItem[]>(
    () => (anchor ? build().map((it) => ({ key: it.key, label: it.label, separator: it.separator, testId: `board-menu-${it.key}`, onClick: () => run(it.action) })) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [anchor]
  )
  const menu = anchor ? <PopMenu anchor={anchor} items={items} onClose={close} /> : null
  return { onContextMenu, onMouseDownCapture, menu }
}

/** 给一块区域挂右键菜单：display: contents 的包裹层不影响布局，右键事件从子元素冒泡上来。 */
export function MenuZone({ build, extra, children }: { build: () => BoardMenuItem[]; extra?: (a: BoardMenuAction) => boolean; children: React.ReactNode }): React.JSX.Element {
  const m = useBoardMenu(build, extra)
  return (
    <div style={{ display: 'contents' }} onContextMenu={m.onContextMenu} onMouseDownCapture={m.onMouseDownCapture}>
      {children}
      {m.menu}
    </div>
  )
}
