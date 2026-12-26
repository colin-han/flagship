import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 子进程来源汇总的日志大小上限：超过就轮转成 `.1`（只保留一份旧的）。 */
export const EXEC_LOG_MAX_BYTES = 512 * 1024

/** 往 `<数据目录>/logs/exec.log` 追加一行汇总。行里只有来源标签、次数和耗时，不含命令参数与路径。 */
export async function appendExecLog(dataDir: string, line: string, at: Date, maxBytes = EXEC_LOG_MAX_BYTES): Promise<void> {
  const dir = join(dataDir, 'logs')
  const file = join(dir, 'exec.log')
  await mkdir(dir, { recursive: true })
  const size = await stat(file).then((s) => s.size, () => 0)
  if (size >= maxBytes) await rename(file, `${file}.1`)
  await appendFile(file, `${at.toISOString()} ${line}\n`)
}
