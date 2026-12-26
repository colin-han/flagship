import { describe, expect, it, vi } from 'vitest'

import { appMergeHooks, type RoleSwitchServiceHost } from '../../../src/main/controller/roleSwitch'
import type { ProjectContext } from '../../../src/main/controller/types'

describe('reviewer 停下后由 app 接手（TK-584）', () => {
  it('接上合并队列，并立即重新派单：停下之前子任务因为同步被挡住，不能等到下一轮定时检查', async () => {
    const kick = vi.fn()
    const checkDispatch = vi.fn(async () => undefined)
    const hooks = appMergeHooks(() => ({ checkDispatch }) as unknown as RoleSwitchServiceHost)

    await hooks.takeOver?.({ appMerge: { kick } } as unknown as ProjectContext, 'reviewer')

    expect(kick).toHaveBeenCalledOnce()
    expect(checkDispatch).toHaveBeenCalledOnce()
  })
})
