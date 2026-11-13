import { execFile } from 'node:child_process'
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
  const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  return stdout.trim()
}

/**
 * 只读检查：`dir` 所属主仓库已在 ~/.claude.json 中被信任（worktree 继承主仓库信任）。
 * 永不写 ~/.claude.json。
 */
export async function ensureTrusted(dir: string, deps: TrustDeps = {}): Promise<void> {
  const configPath = deps.claudeConfigPath ?? path.join(os.homedir(), '.claude.json')
  const readFile = deps.readFile ?? ((p: string) => fs.readFile(p, 'utf8'))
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
  const repo = await realpath(path.dirname(commonDir))

  const hint = `仓库 ${repo} 尚未被 Claude Code 信任：请在 ${repo} 运行一次 \`claude\` 并接受信任提示后重试`
  let trusted: boolean
  try {
    const cfg = JSON.parse(await readFile(configPath)) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> }
    trusted = cfg.projects?.[repo]?.hasTrustDialogAccepted === true
  } catch {
    trusted = false
  }
  if (!trusted) throw new Error(hint)
}
