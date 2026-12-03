import { useEffect } from 'react'
import { groupShortcuts } from '@shared/shortcutRegistry'
import { useStore } from '../store'

/** 快捷键列表弹层（TK-170）：⌘/ 打开，Esc、再按 ⌘/ 或点遮罩关闭；内容来自快捷键注册表。 */
export function ShortcutsDialog(): React.JSX.Element | null {
  const open = useStore((s) => s.shortcutsOpen)
  const close = useStore((s) => s.closeShortcuts)
  useEffect(() => {
    if (!open) return
    // 捕获阶段处理 Esc 并拦下，避免同时关闭下面的详情面板。
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      close()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open, close])
  if (!open) return null
  return (
    <div className="modal-backdrop" onClick={close} data-testid="shortcuts-backdrop">
      <div className="modal shortcuts-dialog" role="dialog" aria-label="键盘快捷键" data-testid="shortcuts-dialog" onClick={(e) => e.stopPropagation()}>
        <h3>键盘快捷键</h3>
        {/* 窗口够宽时两列（TK-364）：分组整体排布，不拆到两列 */}
        <div className="shortcut-columns">
          {groupShortcuts().map(({ group, items }) => (
            <section key={group} className="shortcut-group">
              <h4>{group}</h4>
              <dl>
                {items.map((s) => (
                  <div key={s.id} className="shortcut-row" data-shortcut-id={s.id}>
                    <dt>
                      <kbd className="kbd-static">{s.keys}</kbd>
                    </dt>
                    <dd>{s.desc}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <div className="hint">Esc 或再按 ⌘/ 关闭</div>
      </div>
    </div>
  )
}
