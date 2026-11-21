import { execFile } from 'node:child_process'
import { recordExec } from '../execStats'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface TrustDeps {
  claudeConfigPath?: string
  readFile?: (p: string) => Promise<string>
  realpath?: (p: string) => Promise<string>
  gitCommonDir?: (dir: string) => Promise<string>
}

async function defaultGitCommonDir(dir: string): Promise<string> {
  recordExec('git:rev-parse')
  const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  return stdout.trim()
}

/** 信任判定用的目录：`dir` 所属主仓库的真实路径（worktree 继承主仓库信任）。只读。 */
export async function trustRoot(dir: string, deps: TrustDeps = {}): Promise<string> {
  const realpath = deps.realpath ?? ((p: string) => fs.realpath(p))
  const gitCommonDir = deps.gitCommonDir ?? defaultGitCommonDir
  let commonDir: string
  try {
    commonDir = await gitCommonDir(dir)
  } catch (e) {
    throw new Error(`无法确定 ${dir} 所属的 git 仓库：${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
  if (path.basename(commonDir) !== '.git') {
    throw new Error(`不支持 bare 仓库布局（git common dir：${commonDir}），请使用带工作区的普通仓库`)
  }
  try {
    return await realpath(path.dirname(commonDir))
  } catch (e) {
    throw new Error(`无法解析主仓库路径 ${path.dirname(commonDir)}：${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
}

/** ~/.claude.json 的路径（只读用）。 */
export function claudeConfigPath(deps: TrustDeps = {}): string {
  return deps.claudeConfigPath ?? path.join(os.homedir(), '.claude.json')
}

/**
 * 只读检查：`dir` 所属主仓库已在 ~/.claude.json 中被信任（worktree 继承主仓库信任）。
 * 永不写 ~/.claude.json。
 */
export async function ensureTrusted(dir: string, deps: TrustDeps = {}): Promise<void> {
  const configPath = claudeConfigPath(deps)
  const readFile = deps.readFile ?? ((p: string) => fs.readFile(p, 'utf8'))
  const repo = await trustRoot(dir, deps)

  const hint = `仓库 ${repo} 尚未被 Claude Code 信任：请在 ${repo} 运行一次 \`claude\` 并接受信任提示后重试`
  let raw: string
  try {
    raw = await readFile(configPath)
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT') throw new Error(hint, { cause: e })
    throw new Error(`读取 ${configPath} 失败：${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
  let cfg: { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> }
  try {
    cfg = JSON.parse(raw) as typeof cfg
  } catch (e) {
    throw new Error(`解析 ${configPath} 失败（JSON 损坏）：${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
  if (cfg.projects?.[repo]?.hasTrustDialogAccepted !== true) throw new Error(hint)
}
