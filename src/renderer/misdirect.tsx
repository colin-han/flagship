import { useCallback, useRef, useState } from 'react'
import { findCrossProject, type CrossProjectHit } from '@shared/crossProject'
import { useStore } from './store'
import type { MisdirectDecision } from './misdirectLogic'

/** 本地检查消息是否像是给别的已打开项目的（TK-136）。检查失败（IPC 异常）时不拦截。 */
export async function detectCrossProject(text: string): Promise<CrossProjectHit | undefined> {
  try {
    const { current, others } = await window.flagship.listOpenProjectTerms()
    return findCrossProject(text, current, others)
  } catch {
    return undefined
  }
}

/**
 * 发送前防发错项目：`confirmMisdirect(text)` 没命中时直接返回 send；命中时弹出确认框，等用户选择。
 * 把返回的 `dialog` 渲染在组件里即可。
 */
export function useMisdirectGuard(): { confirmMisdirect: (text: string) => Promise<MisdirectDecision>; dialog: React.JSX.Element | null } {
  const [pending, setPending] = useState<CrossProjectHit | null>(null)
  const resolver = useRef<((d: MisdirectDecision) => void) | null>(null)
  const currentName = useStore((s) => s.projects.find((p) => p.slug === s.currentSlug)?.name ?? s.currentSlug ?? '')

  const confirmMisdirect = useCallback(async (text: string): Promise<MisdirectDecision> => {
    const hit = await detectCrossProject(text)
    if (!hit) return { kind: 'send' }
    return new Promise<MisdirectDecision>((resolve) => {
      resolver.current = resolve
      setPending(hit)
    })
  }, [])

  const choose = (d: MisdirectDecision): void => {
    resolver.current?.(d)
    resolver.current = null
    setPending(null)
  }

  const dialog = pending ? (
    <div className="modal-backdrop" role="presentation">
      <div className="modal" role="dialog" aria-label="可能发错了项目" data-testid="misdirect-dialog">
        <h3>可能发错了项目</h3>
        <p>
          这条消息提到了 <strong>{pending.name}</strong>，你当前在 <strong>{currentName}</strong>。
        </p>
        <div className="row actions">
          <button type="button" className="btn" onClick={() => choose({ kind: 'send', confirmed: true })}>
            仍发到 {currentName}
          </button>
          <button type="button" className="btn primary" autoFocus onClick={() => choose({ kind: 'forward', slug: pending.slug, name: pending.name })}>
            改发到 {pending.name}
          </button>
          <button type="button" className="btn" onClick={() => choose({ kind: 'cancel' })}>
            取消
          </button>
        </div>
      </div>
    </div>
  ) : null

  return { confirmMisdirect, dialog }
}
