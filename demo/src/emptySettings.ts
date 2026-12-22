import type { SettingsView } from '@shared/ipc'

/** 全局设置的空值：全部用缺省；巡检等后台功能在演示里不存在，数值只为满足类型。 */
export const EMPTY_SETTINGS: SettingsView = {
  settings: {},
  defaults: {
    mcpPort: 0,
    selfProject: '',
    releaseBranch: 'main',
    taskReviewIntervalMin: 0,
    gitAutoFetchMin: 0,
    watchdog: {
      enabled: false,
      intervalSec: 60,
      stuckBusyMin: 20,
      stuckSilentMin: 10,
      offlineMin: 2,
      dirtyMin: 10,
      dedupeMin: 30,
      mcpFailures: 2,
      taskOwnerOfflineMin: 10,
      taskMultiInProgress: 2,
      taskReviewStaleMin: 30,
      taskReviewMergedMin: 15,
      discussionAnsweredMin: 30,
      discussionNeedsUserMin: 10_080,
      mergeStaleMin: 30,
      longRunMin: 30,
      overloadFactor: 2,
      overloadMin: 5
    },
    terminal: { fontSize: 13, lineHeight: 1.2 },
    defaultModel: 'sonnet'
  },
  limits: { terminal: { fontSize: { min: 8, max: 32 }, lineHeight: { min: 1, max: 2.5 } } },
  effects: {},
  dataDir: '',
  secretKeys: [],
  secretStorageAvailable: false,
  builtinProfiles: [],
  profileUsage: {},
  modelProfileUsage: {}
}
