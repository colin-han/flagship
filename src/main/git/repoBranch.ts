import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { RepoBranchCheck } from '../../shared/repoBranch'
import { validBranch } from '../../shared/subRepos'
import { recordExec } from '../execStats'
import { execBounded, type BoundedExecError } from '../proc/boundedExec'
import { parseWorktreeList, type GitResultFn } from './integrationDir'

/**
 * 一个仓库的工作分支：联网查远端有没有、和本地比，再按结果建出或快进本地分支（docs/requirements/multi-repo.md §1.3）。
 * 主仓库和子仓库共用。只新建分支或快进，不强制移动、不删除、不推送；远端跟踪引用会跟着更新。
 */

export interface RepoBranchDeps {
  /** 只碰本机的 git 调用 */
  git: GitResultFn
  /** 联网的 git 调用：有超时、不弹认证输入 */
  net: GitResultFn
}

const LS_TIMEOUT_MS = 30_000
const FETCH_TIMEOUT_MS = 180_000
/** 推送前会运行仓库自己的 pre-push 钩子 */
const PUSH_TIMEOUT_MS = 600_000
const timeoutOf = (verb: string | undefined): number => (verb === 'push' ? PUSH_TIMEOUT_MS : verb === 'fetch' ? FETCH_TIMEOUT_MS : LS_TIMEOUT_MS)
const MAX_PARALLEL = 4
const COMMITS_SHOWN = 5

let running = 0
const queue: Array<() => void> = []
/** 子仓库多时不同时连太多 */
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((r) => queue.push(r))
  else running++
  try {
    return await fn()
  } finally {
    const next = queue.shift()
    if (next) next()
    else running--
  }
}

/** 不等人输入：终端、图形密码框、ssh 都不提问，要认证就直接失败 */
export function quietNetEnv(env: NodeJS.ProcessEnv, sshCommand: string | undefined): NodeJS.ProcessEnv {
  const ssh = env.GIT_SSH_COMMAND?.trim() || sshCommand || 'ssh'
  return { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: `${ssh} -o BatchMode=yes -o ConnectTimeout=20` }
}

/** 真正联网的执行器；git 是读本机配置用的 */
export const realNet =
  (git: GitResultFn, env: NodeJS.ProcessEnv = process.env): GitResultFn =>
  (cwd, args) =>
    limited(async () => {
      const ssh = await git(cwd, ['config', '--get', 'core.sshCommand'])
      recordExec(`git:${args[0] ?? ''}`)
      try {
        const r = await execBounded('git', ['-c', 'credential.interactive=false', ...args], { cwd, timeout: timeoutOf(args[0]), env: quietNetEnv(env, ssh.code === 0 ? ssh.stdout.trim() : undefined) })
        return { code: 0, ...r }
      } catch (e) {
        const err = e as BoundedExecError
        return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.timedOut ? '等太久没有回应' : err.stderr?.trim() || err.message }
      }
    })

export interface RepoBranchOptions {
  /** 子仓库：目录本身必须是仓库的根，两边都没有时另查默认分支 */
  sub: boolean
  /** 用户选的远端；不设 = origin */
  remote?: string
  /** 不联网，按上次拉取的结果 */
  lastFetch?: boolean
}

/** 检查结果，带动手时要核对的提交号 */
export interface RepoBranchPlan extends RepoBranchCheck {
  local?: string
  remoteTip?: string
}

/** 去掉只给主进程用的提交号 */
export function publicCheck(p: RepoBranchPlan): RepoBranchCheck {
  const c = { ...p }
  delete c.local
  delete c.remoteTip
  return c
}

/** git 的出错输出里说明原因的那一行；地址里的账号、密钥去掉 */
export function gitReason(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !/^(warning|hint):/i.test(l))
  return (lines[0] ?? '').replace(/^(fatal|error): /, '').replace(/\/\/[^/@\s]+@/g, '//')
}

async function lastFetchedAt(git: GitResultFn, dir: string): Promise<number | undefined> {
  const r = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir'])
  if (r.code !== 0) return undefined
  const times = await Promise.all([...new Set(r.stdout.trim().split('\n'))].map((d) => stat(path.join(d, 'FETCH_HEAD')).then((s) => s.mtimeMs, () => 0)))
  return Math.max(...times) || undefined
}

/** `git ls-remote --symref <远端> HEAD refs/heads/<分支>` → 默认分支、默认分支的提交、工作分支的提交 */
function parseLsRemote(out: string, branch: string): { defaultBranch?: string; defaultTip?: string; tip?: string } {
  const r: { defaultBranch?: string; defaultTip?: string; tip?: string } = {}
  for (const line of out.split('\n')) {
    const [left = '', name] = line.split('\t')
    if (name === 'HEAD') {
      const link = /^ref: refs\/heads\/(.+)$/.exec(left)?.[1]
      if (link !== undefined) r.defaultBranch = link
      else r.defaultTip = left
    } else if (name === `refs/heads/${branch}`) r.tip = left
  }
  return r
}

/** 查一个仓库的工作分支。除了更新远端跟踪引用，不改任何东西。 */
export async function checkRepoBranch(deps: RepoBranchDeps, dir: string, branch: string, o: RepoBranchOptions): Promise<RepoBranchPlan> {
  const { git, net } = deps
  const base = { branch, remotes: [] as string[] }
  const failed = (reason: string): RepoBranchPlan => ({ ...base, state: 'error', reason })
  if (!validBranch(branch)) return failed(`分支名不合法：${branch}`)
  const top = await git(dir, ['rev-parse', '--show-toplevel']).catch((e: unknown) => ({ code: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }))
  if (top.code !== 0) return failed(`读不了 git 信息：${gitReason(top.stderr) || '没有输出'}`)
  // `.git` 损坏时 git 会向上找到主仓库，不能在那里建分支
  if (o.sub && (await realpath(top.stdout.trim()).catch(() => '')) !== (await realpath(dir).catch(() => dir))) return failed('不是独立的 git 仓库（.git 缺失或损坏）')

  const listed = await git(dir, ['remote'])
  if (listed.code !== 0) return failed(`读不了远端列表：${gitReason(listed.stderr)}`)
  base.remotes = listed.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
  const tipOf = async (ref: string): Promise<string | undefined> => {
    const r = await git(dir, ['rev-parse', '--verify', '--quiet', ref])
    return r.code === 0 ? r.stdout.trim() : undefined
  }
  const local = await tipOf(`refs/heads/${branch}`)
  const nothing = async (extra: Partial<RepoBranchPlan>): Promise<RepoBranchPlan> => ((await tipOf('HEAD')) === undefined ? { ...failed('仓库里还没有任何提交'), ...extra } : { ...base, ...extra, state: 'none' })
  if (base.remotes.length === 0) return local === undefined ? nothing({}) : { ...base, state: 'use-local', local }

  const remote = o.remote ?? 'origin'
  if (!base.remotes.includes(remote)) return { ...base, state: 'choose-remote' }
  const tracking = `refs/remotes/${remote}/${branch}`
  let remoteTip: string | undefined
  let defaultBranch: string | undefined
  let from: Partial<RepoBranchPlan> = {}
  if (o.lastFetch) {
    remoteTip = await tipOf(tracking)
    const head = await git(dir, ['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`])
    if (head.code === 0) defaultBranch = head.stdout.trim().slice(`refs/remotes/${remote}/`.length)
    from = { fromLastFetch: true, ...(await fetched(git, dir)) }
  } else {
    const unreachable = async (stderr: string): Promise<RepoBranchPlan> => ({ ...base, state: 'unreachable', remote, reason: gitReason(stderr) || '没有给出原因', ...(await fetched(git, dir)) })
    const ls = await net(dir, ['ls-remote', '--symref', remote, 'HEAD', `refs/heads/${branch}`])
    if (ls.code !== 0) return unreachable(ls.stderr)
    const seen = parseLsRemote(ls.stdout, branch)
    defaultBranch = seen.defaultBranch
    const want: string[] = []
    if (seen.tip !== undefined && (await tipOf(tracking)) !== seen.tip) want.push(branch)
    // 两边都没有的子仓库从默认分支开始，也取到最新
    if (o.sub && seen.tip === undefined && local === undefined && defaultBranch !== undefined && (await tipOf(`refs/remotes/${remote}/${defaultBranch}`)) !== seen.defaultTip) want.push(defaultBranch)
    if (want.length > 0) {
      const f = await net(dir, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', remote, ...want.map((b) => `+refs/heads/${b}:refs/remotes/${remote}/${b}`)])
      if (f.code !== 0) return unreachable(f.stderr)
    }
    remoteTip = seen.tip === undefined ? undefined : await tipOf(tracking)
  }

  const known = { ...base, ...from, remote, ...(defaultBranch !== undefined ? { defaultBranch } : {}) }
  if (local === undefined && remoteTip === undefined) return nothing({ ...from, remote, ...(defaultBranch !== undefined ? { defaultBranch } : {}) })
  if (local === undefined) return { ...known, state: 'use-remote', remoteTip }
  if (remoteTip === undefined) return { ...known, state: 'use-local', local }
  const both = { ...known, local, remoteTip }
  if (local === remoteTip) return { ...both, state: 'use-local', ahead: 0, behind: 0 }
  const count = await git(dir, ['rev-list', '--left-right', '--count', `${remoteTip}...${local}`])
  const [behind, ahead] = count.stdout.trim().split(/\s+/).map(Number)
  if (count.code !== 0 || behind === undefined || ahead === undefined || Number.isNaN(behind + ahead)) return failed(`比较不了本地和 ${remote} 的 ${branch}：${gitReason(count.stderr)}`)
  if (behind === 0) return { ...both, state: 'use-local', ahead, behind }
  if (ahead > 0) {
    const only = async (range: string): Promise<string[]> => commitLines((await git(dir, ['log', `-n${COMMITS_SHOWN}`, '--format=%h %s', range])).stdout)
    return { ...both, state: 'diverged', ahead, behind, onlyLocal: await only(`${remoteTip}..${local}`), onlyRemote: await only(`${local}..${remoteTip}`) }
  }
  const at = parseWorktreeList((await git(dir, ['worktree', 'list', '--porcelain'])).stdout).find((w) => w.branch === branch)?.dir
  if (at === undefined) return { ...both, state: 'update', ahead, behind }
  const dirty = await git(at, ['status', '--porcelain', '--untracked-files=no'])
  if (dirty.code !== 0) return { ...both, state: 'update-blocked', ahead, behind, checkedOutAt: at, reason: `它登记在 ${at}，但读不了那里的状态` }
  return { ...both, state: dirty.stdout.trim() === '' ? 'update' : 'update-blocked', ahead, behind, checkedOutAt: at }
}

export const commitLines = (out: string): string[] => out.split('\n').filter((l) => l.trim() !== '')

const fetched = async (git: GitResultFn, dir: string): Promise<{ fetchedAt?: number }> => {
  const t = await lastFetchedAt(git, dir)
  return t === undefined ? {} : { fetchedAt: t }
}

/**
 * 按检查结果动手：建出同名本地分支，或把落后的快进。其余情况什么都不做。
 * 检查之后仓库又变了、或 git 拒绝时返回有问题的结果，不抛错。
 */
export async function applyRepoBranch(git: GitResultFn, dir: string, p: RepoBranchPlan): Promise<RepoBranchPlan> {
  const { branch, remote, remoteTip, local, checkedOutAt, defaultBranch } = p
  const ref = `refs/heads/${branch}`
  if (p.state === 'use-remote' && remoteTip !== undefined && remote !== undefined) {
    const r = await git(dir, ['branch', '--no-track', branch, remoteTip])
    if (r.code !== 0) return { ...p, state: 'error', reason: `建不出分支 ${branch}：${gitReason(r.stderr)}` }
    // 只取单个分支的克隆里 --track 会失败，直接写配置
    await git(dir, ['config', `branch.${branch}.remote`, remote])
    await git(dir, ['config', `branch.${branch}.merge`, ref])
    return { ...p, local: remoteTip }
  }
  if (p.state === 'update' && remoteTip !== undefined && local !== undefined) {
    const blocked = (reason: string): RepoBranchPlan => ({ ...p, state: 'update-blocked', reason })
    if (checkedOutAt !== undefined) {
      if ((await git(checkedOutAt, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim() !== ref) return blocked(`${checkedOutAt} 刚刚切换了分支`)
      const r = await git(checkedOutAt, ['merge', '--ff-only', '--quiet', remoteTip])
      if (r.code !== 0) return blocked(`git 拒绝更新：${gitReason(r.stderr) || gitReason(r.stdout)}`)
    } else {
      const r = await git(dir, ['update-ref', ref, remoteTip, local])
      if (r.code !== 0) return blocked(`分支刚刚变过：${gitReason(r.stderr)}`)
    }
    return { ...p, local: remoteTip }
  }
  // 记下默认分支，以后不联网也知道从哪里开始
  if (p.state === 'none' && remote !== undefined && defaultBranch !== undefined && !p.fromLastFetch) {
    await git(dir, ['symbolic-ref', `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/${defaultBranch}`])
  }
  return p
}
