import { useMemo } from 'react'
import type { ResourceSnapshot } from '@shared/resources'
import { waitLookup } from '@shared/taskWait'
import { useStore } from './store'
import { useResources } from './resourceStore'
import type { WaitOf } from './taskRowLogic'

type BoardState = Pick<ReturnType<typeof useStore.getState>, 'currentSlug' | 'tasks' | 'discussions' | 'phases' | 'dispatchWaits'>

/** 当前项目里任意任务的等待状态；界面各处都从这里取，条件变化后一起更新。 */
export const waitOfState = (s: BoardState, resources: ResourceSnapshot | null, now: number): WaitOf =>
  waitLookup({ now, project: s.currentSlug, tasks: s.tasks, discussions: s.discussions, phases: s.phases, resources, dispatches: s.currentSlug === null ? undefined : s.dispatchWaits[s.currentSlug] })

export function useWaitOf(now: number): WaitOf {
  const currentSlug = useStore((s) => s.currentSlug)
  const tasks = useStore((s) => s.tasks)
  const discussions = useStore((s) => s.discussions)
  const phases = useStore((s) => s.phases)
  const dispatchWaits = useStore((s) => s.dispatchWaits)
  const resources = useResources((s) => s.snapshot)
  return useMemo(() => waitOfState({ currentSlug, tasks, discussions, phases, dispatchWaits }, resources, now), [currentSlug, tasks, discussions, phases, dispatchWaits, resources, now])
}
