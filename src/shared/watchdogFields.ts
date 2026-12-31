import type { WatchdogThresholds } from './types'

/** 巡检阈值项：设置页的表单与设置清单共用。 */
export const WATCHDOG_FIELDS: Array<{ key: Exclude<keyof WatchdogThresholds, 'enabled'>; label: string; unit: string }> = [
  { key: 'intervalSec', label: '巡检间隔', unit: '秒' },
  { key: 'stuckBusyMin', label: '忙碌多久才可能算卡住', unit: '分钟' },
  { key: 'stuckSilentMin', label: '无输出多久才算卡住', unit: '分钟' },
  { key: 'offlineMin', label: '离线 / 失败多久后告警', unit: '分钟' },
  { key: 'dirtyMin', label: '主工作目录不干净多久后告警', unit: '分钟' },
  { key: 'dedupeMin', label: '同一问题多久内不重复告警', unit: '分钟' },
  { key: 'mcpFailures', label: 'MCP 自检连续失败几次后告警', unit: '次' },
  { key: 'taskOwnerOfflineMin', label: '任务负责人离线多久后告警', unit: '分钟' },
  { key: 'taskMultiInProgress', label: '同一负责人同时进行几个任务时告警', unit: '个' },
  { key: 'taskReviewMergedMin', label: '任务分支已合入但仍在 review 多久没有合并结果时告警', unit: '分钟' },
  { key: 'taskReviewStaleMin', label: '任务在 review 多久没有合并结果时告警', unit: '分钟' },
  { key: 'discussionAnsweredMin', label: '话题停在“已回答”多久后提醒订阅者处理', unit: '分钟' },
  { key: 'discussionNeedsUserMin', label: '话题停在“等待回答”多久后提醒 Architect 催问或关闭', unit: '分钟' },
  { key: 'mergeStaleMin', label: '合并进行多久后提示“合并长时间未完成”', unit: '分钟' },
  { key: 'longRunMin', label: '会话下的命令运行多久后显示为长时间运行', unit: '分钟' },
  { key: 'overloadFactor', label: '系统过载：load average 超过 CPU 核数的几倍', unit: '倍' },
  { key: 'overloadMin', label: '系统过载：持续多久才提示', unit: '分钟' }
]
