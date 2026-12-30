import { readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { migrateStressChecks } from '../../shared/mergeChecks'
import { writeFileAtomic } from '../store/atomicFile'

/** 压力段（已删除）的旧数据迁移：配置改成全量测试，在主入口说明一次。 */

const NOTICE_FILE = 'full-test-notice.json'
/** 旧版记录正在跑的压力段 */
const OLD_RUN_FILE = 'stress-run.json'

const TEXT =
  '「压力段」已经去掉，改为「全量测试」：原来的压力段命令已自动改成全量测试命令。阶段完成前会自动跑一次，也可以在左栏「全量测试」里手动开始。**每晚自动运行现在是关闭的**，需要的话在项目设置的「合并检查」里打开。正在等压力段的任务已经清掉，不用处理。'

/** project.json 里有旧的压力段设置时改写；返回是否改过。 */
export function migrateProjectStress(raw: Record<string, unknown>): { raw: Record<string, unknown>; changed: boolean } {
  const checks = raw['mergeChecks']
  const next = typeof checks === 'object' && checks !== null && !Array.isArray(checks) ? migrateStressChecks(checks as Record<string, unknown>) : undefined
  return next ? { raw: { ...raw, mergeChecks: next }, changed: true } : { raw, changed: false }
}

/** 迁移过配置：记下来，等项目打开时说明。 */
export const markStressMigrated = (configFile: string): Promise<void> => writeFileAtomic(join(dirname(configFile), NOTICE_FILE), '{}\n')

export async function takeStressMigrationNotice(projectDir: string, tell: (text: string) => Promise<void>): Promise<boolean> {
  await unlink(join(projectDir, OLD_RUN_FILE)).catch(() => undefined)
  const file = join(projectDir, NOTICE_FILE)
  if ((await readFile(file).catch(() => undefined)) === undefined) return false
  await tell(TEXT)
  await unlink(file)
  return true
}
