import type { DiscussionDetail, DiscussionSummary } from '../api'
import type { FormAnswers } from '@flagship/board-core'

// tab 调 host 的 HTTP 接口：同源相对路径，浏览器自动带上页面的鉴权（不另发 token、不把凭据放进 URL）。

const BASE = '/flagship-board/api/'

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(BASE + path, { credentials: 'same-origin', ...init })
  const data = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
  return data
}

const post = <T>(path: string, body: Record<string, unknown>): Promise<T> => call<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

export interface Scope {
  workspaceId: string
  sessionId: string
}

export interface Delivery {
  delivered: 'in-window' | 'late' | 'none' | 'failed'
  reason?: string
}

export const boardApi = {
  context: (sessionId: string) => call<{ workspaceId: string; title: string }>(`context?sessionId=${encodeURIComponent(sessionId)}`),
  list: (s: Scope) => call<{ discussions: DiscussionSummary[] }>(`discussions?workspaceId=${encodeURIComponent(s.workspaceId)}`),
  get: (s: Scope, id: string) => call<DiscussionDetail>(`discussion?workspaceId=${encodeURIComponent(s.workspaceId)}&id=${encodeURIComponent(id)}`),
  answer: (s: Scope, id: string, formKey: string, answers: FormAnswers, note: string) => post<{ status: string; delivery: Delivery }>('answer', { ...s, id, formKey, answers, note }),
  reply: (s: Scope, id: string, body: string) => post<{ status: string }>('reply', { ...s, id, body }),
  settle: (s: Scope, id: string, conclusion: string) => post<{ status: string }>('settle', { ...s, id, conclusion }),
  close: (s: Scope, id: string, reason: string) => post<{ status: string }>('close', { ...s, id, reason }),
  eventsUrl: (s: Scope) => `${BASE}events?workspaceId=${encodeURIComponent(s.workspaceId)}`
}
