import { WORKER_NAME_RE } from './roles'

/** 计划任务文件正文 = 任务正文模板 + `## 运行记录`（每次触发追加一行）。 */
export const RUN_LOG_HEADING = '## 运行记录'

/** 把正文拆成任务模板与运行记录（以最后一个运行记录标题为界）。 */
export function splitSchedulerBody(body: string): { template: string; log: string } {
  const i = body.lastIndexOf(`\n${RUN_LOG_HEADING}`)
  if (i < 0) return { template: body.trim(), log: '' }
  return { template: body.slice(0, i).trim(), log: body.slice(i + 1 + RUN_LOG_HEADING.length).trim() }
}

/** scheduler 名规则同 watcher / worker 名：小写字母开头，仅含小写字母、数字、连字符，长度 2-31。合法返回 undefined。 */
export function validateSchedulerName(name: string): string | undefined {
  return WORKER_NAME_RE.test(name) ? undefined : '名字需以小写字母开头，仅含小写字母、数字、连字符，长度 2-31'
}
