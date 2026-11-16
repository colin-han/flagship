import type { LoginProfileState } from '@shared/login'
import { shortTarget } from './routing'

export interface LoginUi {
  /** modal：弹确认框（需要用户决定）；bar：顶部进度条 */
  kind: 'modal' | 'bar'
  title: string
  /** 正文（确认框里的一句话 / 顶部条的文字） */
  text: string
  /** failed 阶段列出的失败会话及原因 */
  failures: Array<{ session: string; detail: string }>
  /** waiting 阶段：执行登录的会话（完整会话名）；顶部条据此提供【打开终端并干预】 */
  interveneTarget?: string
}

const names = (list: readonly string[], slug: string | null): string => list.map((n) => shortTarget(n, slug)).join('、')

/** 把某个 profile 的登录流程状态翻译成界面：prompt / failed 弹框，其余阶段是顶部条。 */
export function describeLogin(s: LoginProfileState, slug: string | null): LoginUi {
  switch (s.phase) {
    case 'prompt':
      return { kind: 'modal', title: '需要重新登录', text: `需要重新登录：${names(s.sessions, slug)}（profile：${s.profile}）`, failures: [] }
    case 'waiting':
      return {
        kind: 'bar',
        title: '等待登录',
        // 终端默认只读（TK-87）：登录要在终端里选方式，必须先进入干预
        text: `请先点【我要干预】，再在终端（${s.runner ? shortTarget(s.runner, slug) : '会话'}）中完成登录（可能会打开浏览器）`,
        failures: [],
        ...(s.runner ? { interveneTarget: s.runner } : {})
      }
    case 'verifying':
      return { kind: 'bar', title: '验证凭据', text: '登录成功，正在验证凭据…', failures: [] }
    case 'recovering':
      return { kind: 'bar', title: '恢复会话', text: `凭据有效，等待 ${s.sessions.length} 个会话恢复…`, failures: [] }
    case 'failed':
      return {
        kind: 'modal',
        title: '登录未完成',
        text: `${s.message ?? '仍有会话没有恢复'}（profile：${s.profile}）${s.sessions.length > 0 && s.failures.length === 0 ? `；仍需要登录：${names(s.sessions, slug)}` : ''}`,
        failures: s.failures.map((f) => ({ session: shortTarget(f.session, slug), detail: f.detail }))
      }
  }
}

/** 剩余分钟数（向上取整），用于"登录超时前还剩"的提示。 */
export const minutesLeft = (deadline: number, now: number): number => Math.max(0, Math.ceil((deadline - now) / 60_000))
