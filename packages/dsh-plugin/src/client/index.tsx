import type { ComponentType } from 'react'
import { DiscussionPane } from './DiscussionPane'

// Flagship 讨论组件的 DSH 浏览器端插件（D-108 M1）：注册右侧栏 tab 类型「讨论」，body 挂在 `sidebar.right.pane.tab` slot 上。
// 构建产物按 DSH 的 lazy-CJS 格式包一层（scripts/build.mjs），react 用 DSH 页面共享的那一份。

const TAB_ID = 'flagship-discussions'
const SLOT = 'sidebar.right.pane.tab'

type Dispose = () => void
interface ClientContext {
  effect(fn: () => Dispose, label?: string): void
  sidebarRightTabs: {
    register(tab: { id: string; kind: string; priority: string; title: () => string; guide: { id: string; order: number; title: () => string; description: () => string }[] }): Dispose
  }
  slots: {
    inject(slot: string, fn: () => Dispose): Dispose
    register<P>(entry: { name: string; key: string; inject: (sessionId: string) => P }, component: ComponentType<P>): Dispose
  }
}

export const inject = ['slots', 'sidebarRightTabs']

export function apply(ctx: ClientContext): void {
  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_ID,
        priority: 'extension',
        title: () => '讨论',
        guide: [{ id: 'open', order: 80, title: () => '讨论', description: () => '本 workspace 的讨论：查看、回答提问、定论' }]
      }),
    'flagship-discussions.type'
  )
  ctx.effect(() => ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, key: TAB_ID, inject: (sessionId: string) => ({ sessionId }) }, DiscussionPane)), 'flagship-discussions.body')
}
