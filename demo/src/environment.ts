/**
 * 装载真实界面之前必须先准备好的页面环境：剧本时间、内存里的本地存储、假的 window.flagship。
 * 界面模块在加载时就会读本地存储与时间，所以入口（main.tsx）要第一个 import 本文件。
 */
import { createDemoDate } from './clock'
import { createFakeApi } from './fakeApi'

let nowMs = 0
export const setDemoNow = (iso: string): void => {
  nowMs = Date.parse(iso)
}

class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>()
  get length(): number {
    return this.items.size
  }
  clear(): void {
    this.items.clear()
  }
  getItem(key: string): string | null {
    return this.items.get(key) ?? null
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null
  }
  removeItem(key: string): void {
    this.items.delete(key)
  }
  setItem(key: string, value: string): void {
    this.items.set(key, String(value))
  }
}

const local = new MemoryStorage()
const session = new MemoryStorage()
/** 观众在界面里折叠、拖动留下的偏好不带到下一步，也不写进浏览器。 */
export const resetStorage = (prefs: Readonly<Record<string, string>> = {}): void => {
  local.clear()
  session.clear()
  for (const [k, v] of Object.entries(prefs)) local.setItem(k, v)
}

export const fake = createFakeApi()

window.Date = createDemoDate(() => nowMs)
Object.defineProperty(window, 'localStorage', { value: local, configurable: true })
Object.defineProperty(window, 'sessionStorage', { value: session, configurable: true })
window.flagship = fake.api
