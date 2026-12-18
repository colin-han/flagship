import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { parseSetupChatLog, type SetupChatLog } from '../../shared/setupChat'

/** 项目数据目录里的创建对话留档文件（TK-520）。 */
export const SETUP_CHAT_FILE = 'setup-chat.json'

/**
 * 写创建对话留档。失败只回调 onError 记日志、不抛出——留档不能影响项目创建。
 * 先写临时文件再改名，读的一方不会看到写了一半的内容。
 */
export async function persistSetupChat(projectDir: string, log: SetupChatLog, onError: (e: unknown) => void): Promise<void> {
  try {
    const file = join(projectDir, SETUP_CHAT_FILE)
    const tmp = `${file}.tmp`
    await fs.writeFile(tmp, `${JSON.stringify(log, null, 2)}\n`, 'utf8')
    await fs.rename(tmp, file)
  } catch (e) {
    onError(e)
  }
}

/** 读创建对话留档；没有文件、内容损坏、没有消息都返回 null（界面不显示卡片）。 */
export async function readSetupChat(projectDir: string): Promise<SetupChatLog | null> {
  try {
    return parseSetupChatLog(JSON.parse(await fs.readFile(join(projectDir, SETUP_CHAT_FILE), 'utf8')))
  } catch {
    return null
  }
}
