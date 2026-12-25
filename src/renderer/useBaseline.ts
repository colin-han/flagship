import { useSyncExternalStore } from 'react'
import { resolveBaseline, type BaselineChoice } from './topicDiff'

/** 各讨论选过的对比基准：只在本次运行内有效；讨论详情里的几个组件共用。 */
const choices = new Map<string, BaselineChoice>()
const listeners = new Set<() => void>()

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** 当前对比基准（null = 不标记）与设置它的函数（TK-570）。 */
export function useBaseline(id: string, version: number): [number | null, (baseline: number | 'none') => void] {
  const choice = useSyncExternalStore(subscribe, () => choices.get(id), () => undefined)
  const set = (baseline: number | 'none'): void => {
    choices.set(id, { baseline, forVersion: version })
    listeners.forEach((l) => l())
  }
  return [resolveBaseline(choice, version), set]
}
