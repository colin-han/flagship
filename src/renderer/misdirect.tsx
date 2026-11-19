import { useCallback, useEffect, useRef, useState } from 'react'
import { findCrossProject, type CrossProjectHit } from '@shared/crossProject'
import { useStore } from './store'
import { decisionKindOf, MISDIRECT_FORWARD_KEY, MISDIRECT_SEND_KEY, misdirectKeyDecision, type MisdirectDecision } from './misdirectLogic'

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
    lastText.current = text
    return new Promise<MisdirectDecision>((resolve) => {
      resolver.current = resolve
      setPending(hit)
    })
  }, [])

  const lastText = useRef('')
  const choose = useCallback((d: MisdirectDecision, hit: CrossProjectHit): void => {
    const resolve = resolver.current
    if (!resolve) return // 已经选过：同一次按键 / 点击不会触发两次
    resolver.current = null
    // 三种选择都记录（TK-178）；点击与 Enter / Esc 快捷键走同一条路径，记录失败不阻断发送。
    void window.flagship.logMisdirectCheck(decisionKindOf(d), hit, lastText.current).catch(() => undefined)
    resolve(d)
    setPending(null)
  }, [])

  // 确认框显示期间：Enter 改发到推荐项目，Esc 仍发到当前项目（TK-177）。捕获阶段处理并拦下，
  // 不让 Esc 连带关闭详情面板 / 其他弹层，也不让 Enter 落到输入框变成换行或发送。
  useEffect(() => {
    if (!pending) return
    const onKey = (e: KeyboardEvent): void => {
      const d = misdirectKeyDecision(e, pending)
      if (d === null) {
        if (e.key === 'Enter' || e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation() // 组合输入 / 重复事件：也不能漏给下层
        }
        return
      }
      e.preventDefault()
      e.stopPropagation()
      choose(d, pending)
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [pending, choose])

  const dialog = pending ? (
    <div className="modal-backdrop" role="presentation">
      <div className="modal" role="dialog" aria-label="可能发错了项目" data-testid="misdirect-dialog">
        <h3>可能发错了项目</h3>
        <p>
          这条消息提到了 <strong>{pending.name}</strong>，你当前在 <strong>{currentName}</strong>。
        </p>
        <div className="row actions">
          <button type="button" className="btn" onClick={() => choose({ kind: 'send', confirmed: true }, pending)}>
            仍发到 {currentName} <span className="btn-key">{MISDIRECT_SEND_KEY}</span>
          </button>
          <button type="button" className="btn primary" autoFocus onClick={() => choose({ kind: 'forward', slug: pending.slug, name: pending.name }, pending)}>
            改发到 {pending.name} <span className="btn-key">{MISDIRECT_FORWARD_KEY}</span>
          </button>
          <button type="button" className="btn" onClick={() => choose({ kind: 'cancel' }, pending)}>
            取消
          </button>
        </div>
      </div>
    </div>
  ) : null

  return { confirmMisdirect, dialog }
}
