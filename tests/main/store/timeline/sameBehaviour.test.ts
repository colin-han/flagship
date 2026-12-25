import { vi } from 'vitest'

/**
 * 换成数据库后读写行为不变（TK-559）：看板存储现有的整套用例，在已启用 timeline.db 的项目上原样再跑一遍。
 * 只读写 events.jsonl 这个文件本身的用例（eventLog.test.ts）不在其中。
 */
vi.mock('../../../../src/main/store/eventLog', async (original) => {
  const m = await original<typeof import('../../../../src/main/store/eventLog')>()
  const { enableTimeline } = await import('../../../helpers/timelineBackend')
  return {
    ...m,
    EventLog: class extends m.EventLog {
      constructor(dir: string) {
        super(dir)
        enableTimeline(dir)
      }
    }
  }
})

await import('../boardStore.test')
await import('../boardStorePort.test')
await import('../boardComments.test')
await import('../discussionKind.test')
await import('../discussionReads.test')
await import('../discussionTopic.test')
