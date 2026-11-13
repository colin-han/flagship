import type { FlagshipApi } from '@shared/ipc'

declare global {
  interface Window {
    /** preload 经 contextBridge 暴露的类型化 API。 */
    flagship: FlagshipApi
  }
}
