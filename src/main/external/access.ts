import { randomBytes } from 'node:crypto'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { ACCESS_FILE, type CliAccess } from '../../shared/externalMessages'
import { writeFileAtomic } from '../store/atomicFile'

/** 每次启动生成新的命令行凭证并写入数据目录（仅当前用户可读）；与 MCP 会话 token 相互独立。返回 token。 */
export async function writeCliAccess(dataDir: string, port: number): Promise<string> {
  const access: CliAccess = { port, token: randomBytes(32).toString('hex') }
  const file = join(dataDir, ACCESS_FILE)
  await writeFileAtomic(file, `${JSON.stringify(access)}\n`, { mode: 0o600 })
  await chmod(file, 0o600)
  return access.token
}
