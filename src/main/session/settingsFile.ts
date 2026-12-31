/**
 * `--settings` 里有密钥时改传文件路径：命令行在进程列表里同机的其他程序都能看到。
 * claude 只记下路径，重启后台会话时重新读取（实测 2.1.358，--bg / --resume / respawn）：
 * 常驻会话的文件要留到会话删除，一次性调用的用完即删。
 */
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { containsSecret } from './modelProvider'

/** 常驻会话的设置文件目录：在各项目数据目录之外，归档包里不会有。 */
export const sessionSettingsDir = (dataDir: string): string => join(dataDir, 'session-settings')
export const sessionSettingsPath = (dir: string, sessionName: string): string => join(dir, `${sessionName}.json`)

export const removeSettingsFile = (file: string): void => {
  if (existsSync(file)) rmSync(file, { force: true })
}

/** 返回可以放进进程参数的 args；没有密钥时原样返回，并删掉 file 处以前留下的文件。 */
export function keepSecretsOffArgv(args: string[], file: string): string[] {
  const i = args.indexOf('--settings') + 1
  if (i === 0 || !containsSecret(args[i])) {
    removeSettingsFile(file)
    return args
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // 先写临时文件再改名：正在重启的会话不会读到半个文件
  const tmp = `${file}.tmp`
  writeFileSync(tmp, args[i], { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, file)
  return args.with(i, file)
}
