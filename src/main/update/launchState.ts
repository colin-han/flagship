import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../store/atomicFile'

/** 新 app 启动成功后写入当前构建提交；守护脚本据此判断新版本是否健康。 */
export const LAUNCH_OK_FILE = 'launch-ok'
/** 重启前写入：正在切换到新版本。 */
export const UPDATE_PENDING_FILE = 'update-pending.json'
/** 守护脚本回滚后写入：新版本启动失败。 */
export const UPDATE_FAILED_FILE = 'update-failed.json'

export interface UpdatePending {
  commit: string
  at: string
}

export interface UpdateFailed {
  commit: string
  reason: string
  at?: string
  /** 用户已在界面确认过提示（该提交仍不会被自动安装） */
  acknowledged?: boolean
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

/** 读 JSON 文件；不存在或内容不合法都返回 undefined（这些文件由脚本写，不能因损坏阻塞启动）。 */
async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
  const text = await readText(file)
  if (text === undefined) return undefined
  try {
    const v: unknown = JSON.parse(text)
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

export const writeLaunchOk = (dataDir: string, commit: string): Promise<void> =>
  writeFileAtomic(join(dataDir, LAUNCH_OK_FILE), `${commit}\n`)

export async function readLaunchOk(dataDir: string): Promise<string | undefined> {
  return (await readText(join(dataDir, LAUNCH_OK_FILE)))?.trim() || undefined
}

export const writePending = (dataDir: string, pending: UpdatePending): Promise<void> =>
  writeFileAtomic(join(dataDir, UPDATE_PENDING_FILE), `${JSON.stringify(pending, null, 2)}\n`)

export async function readPending(dataDir: string): Promise<UpdatePending | undefined> {
  const j = await readJson(join(dataDir, UPDATE_PENDING_FILE))
  return typeof j?.commit === 'string' ? { commit: j.commit, at: typeof j.at === 'string' ? j.at : '' } : undefined
}

export const clearPending = (dataDir: string): Promise<void> => rm(join(dataDir, UPDATE_PENDING_FILE), { force: true })

export const writeUpdateFailed = (dataDir: string, failed: UpdateFailed): Promise<void> =>
  writeFileAtomic(join(dataDir, UPDATE_FAILED_FILE), `${JSON.stringify(failed, null, 2)}\n`)

export async function readUpdateFailed(dataDir: string): Promise<UpdateFailed | undefined> {
  const j = await readJson(join(dataDir, UPDATE_FAILED_FILE))
  if (typeof j?.commit !== 'string' || j.commit === '') return undefined
  return {
    commit: j.commit,
    reason: typeof j.reason === 'string' ? j.reason : '未知原因',
    at: typeof j.at === 'string' ? j.at : undefined,
    acknowledged: j.acknowledged === true ? true : undefined
  }
}

export const clearUpdateFailed = (dataDir: string): Promise<void> => rm(join(dataDir, UPDATE_FAILED_FILE), { force: true })
