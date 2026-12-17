import { useEffect, useState } from 'react'
import type { SetupChatLog } from '@shared/setupChat'
import { setupChatTitle } from '../setupChatCardLogic'
import { Markdown } from './Markdown'

/**
 * 主入口时间线最顶部的「项目创建对话」卡片（TK-520）：用 setup 助手创建的项目，保留当初在聊天框里的对话。
 * 默认折叠；展开后按气泡显示用户 / 助手消息（助手按 markdown 渲染），工具调用只显示一行工具名。
 * 切换项目时由调用方用 key={slug} 重建，折叠状态与内容随之重置。没有留档的项目（手动表单创建的、功能上线前创建的）不显示。列表视图与对话分组视图共用同一个位置。
 */
export function SetupChatCard({ slug }: { slug: string }): React.JSX.Element | null {
  const [log, setLog] = useState<SetupChatLog | null>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let alive = true
    window.flagship.readSetupChat(slug).then(
      (l) => alive && setLog(l),
      () => undefined
    )
    return () => {
      alive = false
    }
  }, [slug])
  if (!log) return null
  return (
    <section className="setup-chat-card" data-testid="setup-chat-card">
      <button type="button" className="setup-chat-card-head" aria-expanded={open} onClick={() => setOpen((o) => !o)} data-testid="setup-chat-card-toggle">
        <span className="setup-chat-card-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        {setupChatTitle(log)}
      </button>
      {open && (
        <div className="setup-chat-card-body" data-testid="setup-chat-card-body">
          {log.messages.map((m, i) =>
            m.role === 'tool' ? (
              <p key={i} className="setup-chat-card-tool">
                🔧 {m.text}
              </p>
            ) : (
              <div key={i} className={`setup-msg ${m.role}`} data-testid={`setup-chat-card-msg-${m.role}`}>
                {m.role === 'assistant' ? <Markdown>{m.text}</Markdown> : <p>{m.text}</p>}
              </div>
            )
          )}
        </div>
      )}
    </section>
  )
}
