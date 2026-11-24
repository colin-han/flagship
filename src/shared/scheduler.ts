import type { Priority } from './types'
import { validateDisplayName } from './workerIdentity'
import type { TaskLevel } from './dispatchRules'

/** 触发规则 / 任务模板的界面修改（TK-282，D-52 q3）：字段缺省 = 不改；cron 非法由服务端校验并报错。 */
export interface SchedulerUpdateInput {
  /** 5 段 cron */
  cron?: string
  /** IANA 时区；空字符串 = 清除（回到本机时区） */
  tz?: string
  task?: { title?: string; body?: string; priority?: Priority; level?: TaskLevel }
  /** 上次生成的任务还没结束时跳过本次 */
  skipIfOpen?: boolean
}

/** 计划任务文件正文 = 任务正文模板 + `## 运行记录`（每次触发追加一行）。 */
export const RUN_LOG_HEADING = '## 运行记录'

/** 把正文拆成任务模板与运行记录（以最后一个运行记录标题为界）。 */
export function splitSchedulerBody(body: string): { template: string; log: string } {
  const i = body.lastIndexOf(`\n${RUN_LOG_HEADING}`)
  if (i < 0) return { template: body.trim(), log: '' }
  return { template: body.slice(0, i).trim(), log: body.slice(i + 1 + RUN_LOG_HEADING.length).trim() }
}

/** scheduler 名只是显示名，规则同 worker / Monitor（validateDisplayName）。合法返回 undefined。 */
export function validateSchedulerName(name: string, others: readonly string[] = []): string | undefined {
  return validateDisplayName(name, others)
}
