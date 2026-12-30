import type { Cause } from '../../shared/verifyReview'
import type { Task } from '../../shared/types'
import type { VerifyRecord } from '../../shared/verify'
import type { GitResult } from '../artifacts/artifactGit'

/**
 * 一个稳定失败是哪次合入引起的（docs/requirements/verification-agent.md 第 2 节「失败后的分析」）。
 *
 * 主工作分支只会前进，所以各任务的合入提交有先后顺序，可以折半查找。查到后再核对三件事，不满足就如实说，不猜：
 * - 上次通过的提交现在还通过；不通过就和代码无关（环境，或测试依赖日期等）；
 * - 合入前的那个提交通过；不通过就是夹在中间的、不是任务带来的提交；
 * - 任务当时验证的样子（分支合到当时的目标分支上）也失败；不失败就是和后来合入的改动合在一起才出现。
 */

/** 不能判断：命令超时、认不出结果、用完了次数等。 */
export class CannotTell extends Error {}

export interface CauseDeps {
  git: (args: readonly string[]) => Promise<GitResult>
  tasks: readonly Task[]
  records: readonly VerifyRecord[]
  /** 测试在这个提交上失败吗；again = 不用以前的结果，再跑一次。不能判断时抛 CannotTell */
  fails: (commit: string, again?: boolean) => Promise<boolean>
  /** 这个提交上那次失败的输出里认出的环境迹象（fails 返回 true 之后查）；没有时返回 undefined */
  sign: (commit: string, again?: boolean) => string | undefined
  /** 把 head 合到 base 上的结果；有冲突返回 undefined */
  merged: (base: string, head: string) => Promise<string | undefined>
}

const short = (c: string): string => c.slice(0, 7)

/** 一段历史里的位置；没有 task 的是末尾那个提交本身 */
interface Point {
  commit: string
  task?: Task
}

/** 这个任务最近一次通过的验证，且验证的就是合入的那个提交。 */
export const passedRecord = (records: readonly VerifyRecord[], taskId: string, head: string): VerifyRecord | undefined => records.findLast((r) => r.taskId === taskId && r.head === head && r.outcome === 'passed')

export async function parentsOf(git: CauseDeps['git'], commit: string): Promise<string[]> {
  const out: string[] = []
  for (const n of [1, 2]) {
    const r = await git(['rev-parse', '--verify', '--quiet', `${commit}^${n}`])
    if (r.code === 0) out.push(r.stdout.trim())
  }
  return out
}

/** 网络、磁盘、依赖或命令缺失：只认各种工具通用的系统错误文字。缺的是自己代码里的文件（相对或绝对路径）不算。 */
const ENVIRONMENT_SIGNS: readonly RegExp[] = [
  /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b/,
  /Could not resolve host|Network is unreachable/i,
  /\bENOSPC\b|No space left on device/i,
  /command not found|\bspawn \S+ ENOENT\b/i,
  /Cannot find (module|package) ['"][^./'"][^'"]*['"]|Executable doesn't exist at/
]
/** 同一段输出里还有断言失败：环境的字样可能只是别的测试打印的，不能算数 */
const ASSERTION = /AssertionError|\bexpect\(|^\s*(Expected|Received)\b.*:/m

export function environmentSign(output: string): string | undefined {
  if (ASSERTION.test(output)) return undefined
  for (const re of ENVIRONMENT_SIGNS) {
    const hit = re.exec(output)
    if (hit) return hit[0]
  }
  return undefined
}

export async function findCause(test: string, good: string | undefined, bad: string, d: CauseDeps): Promise<Cause> {
  const done = (c: Omit<Cause, 'test'>): Cause => ({ test, ...c })
  try {
    if (good === undefined) return done({ kind: 'unknown', note: '全量测试还没有通过过，没有可以比较的提交' })
    if (await d.fails(good)) {
      if (!(await d.fails(good, true))) return done({ kind: 'flaky', note: `上次通过的 ${short(good)} 上也时好时坏` })
      // 两次都认得出环境迹象才算数
      const sign = d.sign(good) && d.sign(good, true)
      if (sign !== undefined) return done({ kind: 'environment', note: `上次通过的 ${short(good)} 现在也失败，输出里有「${sign}」，和这段时间的改动无关` })
      return done({ kind: 'unrelated', note: `上次通过的 ${short(good)} 现在也失败：和这段时间的改动无关，可能是测试依赖日期，也可能是环境` })
    }
    if (good === bad) return done({ kind: 'flaky', note: `同一个提交 ${short(good)} 又通过了` })
    const top = d.tasks.filter((t) => t.parentId === undefined)
    const hit = await firstBad(good, bad, top, d)
    if ('cause' in hit) return done(hit.cause)
    const { task, before, commit } = hit
    // 折半时每个提交只跑了一次：两边再各跑一次，结果变了就是偶发
    if (!(await d.fails(commit, true)) || (await d.fails(before, true))) return done({ kind: 'flaky', note: `在 ${short(before)} 和 ${short(commit)} 上重复跑，结果不一致` })
    const [p1, p2] = await parentsOf(d.git, commit)
    if (p1 === undefined || p2 === undefined) return done({ kind: 'task', taskId: task.id, note: `从 ${short(commit)}（${task.id} 合入）开始失败，之前的 ${short(before)} 通过` })
    const alone = await failsAlone(task, p1, p2, d)
    if (!alone.fails) return done({ kind: 'combo', taskId: task.id, note: `${task.id} 合入后（${short(commit)}）开始失败，但它自己${alone.what}时通过：和${await between(alone.at, p1, top, d)}合在一起才出现` })
    const subs = d.tasks.filter((t) => t.parentId === task.id)
    const inner = subs.length > 0 ? await insideParent(task, p1, p2, subs, d) : undefined
    return done(inner ?? { kind: 'task', taskId: task.id, note: `从 ${short(commit)}（${task.id} 合入）开始失败，之前的 ${short(before)} 通过；${alone.what}时也失败` })
  } catch (e) {
    if (e instanceof CannotTell) return done({ kind: 'unknown', note: e.message })
    throw e
  }
}

/** good..bad 之间第一个失败的合入。 */
async function firstBad(good: string, bad: string, tasks: readonly Task[], d: CauseDeps): Promise<{ task: Task; before: string; commit: string } | { cause: Omit<Cause, 'test'> }> {
  const points = await pointsBetween(good, bad, tasks, d)
  let [lo, hi] = [-1, points.length - 1]
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (await d.fails(points[mid].commit)) hi = mid
    else lo = mid
  }
  const at = points[hi]
  const prev = lo < 0 ? good : points[lo].commit
  const other = (to: string): { cause: Omit<Cause, 'test'> } => ({ cause: { kind: 'other', note: `从 ${short(prev)} 到 ${short(to)} 之间开始失败，这段没有任务合入，是直接提交的改动（直改、文档、发布等）` } })
  if (!at.task) return other(at.commit)
  const [before] = await parentsOf(d.git, at.commit)
  if (before === undefined || before === prev) return { task: at.task, before: prev, commit: at.commit }
  if (await d.fails(before)) return other(before)
  return { task: at.task, before, commit: at.commit }
}

async function pointsBetween(good: string, bad: string, tasks: readonly Task[], d: CauseDeps): Promise<Point[]> {
  const r = await d.git(['rev-list', '--merges', `${good}..${bad}`])
  if (r.code !== 0) throw new CannotTell(`读不到 ${short(good)} 到 ${short(bad)} 的历史`)
  const range = new Set(r.stdout.split('\n'))
  const points: Array<Point & { n: number }> = []
  for (const task of tasks) {
    if (task.mergeCommit === undefined || !range.has(task.mergeCommit)) continue
    // 越往后，比 good 多出来的提交越多
    const n = Number((await d.git(['rev-list', '--count', `${good}..${task.mergeCommit}`])).stdout.trim())
    points.push({ commit: task.mergeCommit, task, n })
  }
  points.sort((a, b) => a.n - b.n)
  return points.at(-1)?.commit === bad ? points : [...points, { commit: bad }]
}

/** 任务当时的样子单独跑：验证过的按验证时的 base，没有的就是分支自己。p1 上通过、合入后失败是已知的。 */
async function failsAlone(task: Task, p1: string, p2: string, d: CauseDeps): Promise<{ fails: boolean; what: string; at: string }> {
  const rec = passedRecord(d.records, task.id, p2)
  if (rec?.base === p1) return { fails: true, what: '合并前验证的那个版本', at: p1 }
  const tree = rec && (await d.merged(rec.base, p2))
  if (rec && tree !== undefined) return { fails: await d.fails(tree), what: '合并前验证的那个版本', at: rec.base }
  const base = (await d.git(['merge-base', p1, p2])).stdout.trim()
  // 分支已经包含合入前的提交：和合入后是同样的内容
  return { fails: base === p1 || (await d.fails(p2)), what: '分支单独', at: base }
}

async function between(from: string, to: string, tasks: readonly Task[], d: CauseDeps): Promise<string> {
  const ids = (await pointsBetween(from, to, tasks, d)).flatMap((p) => p.task?.id ?? [])
  return ids.length === 0 ? '同期的其他改动' : `同期合入的 ${ids.slice(-10).join('、')}${ids.length > 10 ? ' 等' : ''}`
}

/** 父任务引起的，再查是哪个子任务。查不下去时返回 undefined，算父任务自己。 */
async function insideParent(parent: Task, p1: string, p2: string, subs: readonly Task[], d: CauseDeps): Promise<Omit<Cause, 'test'> | undefined> {
  if (!(await d.fails(p2))) return undefined
  const base = (await d.git(['merge-base', p1, p2])).stdout.trim()
  const start = base === '' || (await d.fails(base)) ? p1 : base
  const hit = await firstBad(start, p2, subs, d)
  if ('cause' in hit) return undefined
  const [s1, s2] = await parentsOf(d.git, hit.commit)
  if (s1 === undefined || s2 === undefined) return undefined
  const alone = await failsAlone(hit.task, s1, s2, d)
  if (alone.fails) return { kind: 'task', taskId: hit.task.id, note: `随父任务 ${parent.id} 合入；在父任务分支上从 ${short(hit.commit)}（${hit.task.id} 合入）开始失败，${alone.what}时也失败` }
  return { kind: 'combo', taskId: parent.id, within: true, note: `父任务 ${parent.id} 合入后开始失败；它的子任务 ${hit.task.id} 自己${alone.what}时通过，和${await between(alone.at, s1, subs, d)}合在一起才出现` }
}
