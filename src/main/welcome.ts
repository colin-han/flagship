import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 首次启动欢迎页的「已看过」标记（TK-453）：数据目录下一个空文件，本机标记，不进仓库。
 * - 标记存在 → 不显示；
 * - 没有标记但已有项目（老用户升级）→ 不显示，并补写标记；
 * - 没有标记也没有项目 → 显示，用户跳过 / 看完后写标记。
 */
export const WELCOME_MARKER = 'welcome-seen'

const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false
  )

export async function markWelcomeSeen(dataDir: string): Promise<void> {
  await writeFile(join(dataDir, WELCOME_MARKER), `${new Date().toISOString()}\n`)
}

/** 是否该显示欢迎页；老用户（已有项目）顺手补写标记。 */
export async function shouldShowWelcome(dataDir: string, projectCount: number): Promise<boolean> {
  if (await exists(join(dataDir, WELCOME_MARKER))) return false
  if (projectCount > 0) {
    await markWelcomeSeen(dataDir).catch(() => undefined)
    return false
  }
  return true
}
