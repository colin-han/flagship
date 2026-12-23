import { lstat, mkdir, readlink, symlink, unlink } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import type { CliInstallState } from '../../shared/externalMessages'

export interface CliInstallOptions {
  home: string
  /** app 内命令行工具的完整路径 */
  cliPath: string
  /** 登录 shell 的 PATH */
  pathEnv: string
  /** 上次由我们创建的链接目标（app 换了位置时据此认出自己建的旧链接） */
  previousTarget?: string
}

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT'

/** `~/.local/bin/flagship` 现在的状态；只认指向本 app（或我们上次建的目标）的链接，其余一律算冲突。 */
export async function cliInstallState(o: CliInstallOptions): Promise<CliInstallState> {
  const linkPath = join(o.home, '.local', 'bin', 'flagship')
  const base = { linkPath, cliPath: o.cliPath, inPath: o.pathEnv.split(delimiter).includes(dirname(linkPath)) }
  try {
    const st = await lstat(linkPath)
    if (!st.isSymbolicLink()) return { ...base, state: 'conflict', detail: st.isDirectory() ? '那里是一个目录' : '那里是一个普通文件' }
    const target = await readlink(linkPath)
    if (target === o.cliPath) return { ...base, state: 'installed' }
    if (target === o.previousTarget) return { ...base, state: 'absent' } // 我们建的旧链接，可以直接重建
    return { ...base, state: 'conflict', detail: `那里是指向 ${target} 的链接` }
  } catch (e) {
    if (isMissing(e)) return { ...base, state: 'absent' }
    throw e
  }
}

/** 安装：建链接。已有不是我们建的东西时报错并停止，不覆盖。 */
export async function installCli(o: CliInstallOptions): Promise<CliInstallState> {
  const cur = await cliInstallState(o)
  if (cur.state === 'installed') return cur
  if (cur.state === 'conflict') throw new Error(`${cur.linkPath} 已存在，不是 Flagship 建的链接（${cur.detail}）。没有覆盖它；请先自行移走，再安装。`)
  await mkdir(dirname(cur.linkPath), { recursive: true })
  if (o.previousTarget !== undefined && (await readlink(cur.linkPath).catch(() => undefined)) === o.previousTarget) await unlink(cur.linkPath)
  await symlink(o.cliPath, cur.linkPath) // 期间被别人占用时抛 EEXIST，同样不会覆盖
  return cliInstallState(o)
}

/** 移除：只删我们建的链接。 */
export async function uninstallCli(o: CliInstallOptions): Promise<CliInstallState> {
  const cur = await cliInstallState(o)
  if (cur.state === 'conflict') throw new Error(`${cur.linkPath} 不是 Flagship 建的链接（${cur.detail}），没有删除。`)
  if (cur.state === 'installed') await unlink(cur.linkPath)
  return cliInstallState(o)
}
