import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { SubRepoRisk, SubRepoRiskKind } from '../../shared/subRepoRisk'
import { EXTRA_ROOT, SAVED_CHANGES_ROOT } from '../../shared/projectArchive'
import { findSubRepos, realDeps, type GitDeps } from './gitStatus'

/**
 * 删除 worktree 之前检查里面的子仓库（TK-665）：子仓库通常被主仓库忽略，`git worktree remove` 不会因为它们拒绝，归档也不保存。
 * 只做本地判断，不联网；任何一步失败都算有问题，不当作没问题。
 */

/** 子仓库扫描的深度；依赖目录与 .git 之外都看（构建目录、隐藏目录里也可能放着仓库） */
const MAX_DEPTH = 4
const SKIP = new Set(['node_modules', '.git'])
/** 每条风险列几个示例 */
const DETAILS = 5

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const realpathOr = (p: string): Promise<string> => fs.realpath(p).catch(() => path.resolve(p))
const within = (a: string, b: string): boolean => {
  const rel = path.relative(b, a)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
const lines = (out: string): string[] => out.split('\n').filter((l) => l !== '')

function risk(worktree: string, repo: string, kind: SubRepoRiskKind, count: number, details: string[], fingerprint: string): SubRepoRisk {
  const id = createHash('sha256').update([worktree, repo, kind, fingerprint].join('\0')).digest('hex').slice(0, 16)
  return { id, worktree, repo, kind, count, details: details.slice(0, DETAILS) }
}

/** 读不了的目录要报出来（gitStatus 的 realFs 会当成空目录） */
const strictDeps = (deps: GitDeps): GitDeps => ({
  run: deps.run,
  fs: {
    ...deps.fs,
    subdirs: async (dir) => (await fs.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory() && !SKIP.has(d.name)).map((d) => d.name)
  }
})

const subReposIn = (root: string, deps: GitDeps): Promise<string[]> => findSubRepos(root, strictDeps(deps), { maxDepth: MAX_DEPTH, hidden: true, descend: true })

interface Ref {
  oid: string
  name: string
}

async function refsOf(deps: GitDeps, dir: string): Promise<Ref[]> {
  return lines(await deps.run(dir, ['for-each-ref', '--format=%(objectname) %(objecttype) %(refname)'])).flatMap((l) => {
    const [oid, type, name] = l.split(' ') as [string, string, string]
    return type === 'commit' || type === 'tag' ? [{ oid, name }] : []
  })
}

/** HEAD 指向的提交；还没有任何提交返回 undefined */
async function headOf(deps: GitDeps, dir: string): Promise<string | undefined> {
  try {
    return (await deps.run(dir, ['rev-parse', '--verify', '-q', 'HEAD'])).trim()
  } catch (e) {
    await deps.run(dir, ['symbolic-ref', '-q', 'HEAD']).catch(() => {
      throw e
    })
    return undefined
  }
}

/** 只在 tips 里、不在 excludes 里的提交 */
async function onlyIn(deps: GitDeps, dir: string, tips: readonly string[], excludes: readonly string[]): Promise<string[]> {
  if (tips.length === 0) return []
  return lines(await deps.run(dir, ['rev-list', '--ignore-missing', ...new Set(tips), ...[...new Set(excludes)].map((o) => `^${o}`)]))
}

const subjects = async (deps: GitDeps, dir: string, oids: readonly string[]): Promise<string[]> =>
  Promise.all(oids.slice(0, DETAILS).map(async (o) => (await deps.run(dir, ['log', '-n1', '--format=%h %s', o])).trim()))

/** 删除之后仍在的仓库：本项目里不删的目录中的子仓库（主工作目录等） */
async function survivorTips(deps: GitDeps, repoPath: string, doomed: readonly string[]): Promise<string[]> {
  const listed = lines(await deps.run(repoPath, ['worktree', 'list', '--porcelain'])).filter((l) => l.startsWith('worktree '))
  const dirs = await Promise.all(listed.map((l) => realpathOr(l.slice('worktree '.length))))
  const tips: string[] = []
  for (const root of new Set([await realpathOr(repoPath), ...dirs])) {
    if (doomed.some((d) => within(root, d))) continue
    // 别处的仓库读不了只是少排除一些提交（结果偏保守），不算这次删除的问题
    const rels = await subReposIn(root, deps).catch(() => [])
    for (const rel of rels) {
      const dir = path.join(root, rel)
      // 要删的子仓库、借用要删仓库数据的 worktree 都不算「别处还有」
      if (doomed.some((d) => within(dir, d))) continue
      try {
        const common = await realpathOr((await deps.run(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim())
        if (doomed.some((d) => within(common, d))) continue
        tips.push(...(await refsOf(deps, dir)).map((r) => r.oid))
        const head = await headOf(deps, dir)
        if (head) tips.push(head)
      } catch (e) {
        console.warn(`[子仓库检查] 读取 ${dir} 失败：${errText(e)}`)
      }
    }
  }
  return tips
}

/** 这个子仓库里哪些内容会随打包清单保存 */
interface Packed {
  /** 文件（绝对路径）在打包清单里 */
  has: (file: string) => boolean
  /** git 数据（提交、stash、暂存区）完整在打包清单里 */
  repo: boolean
}

async function packedIn(s: Scan, dir: string, common: string): Promise<Packed> {
  const has = (p: string): boolean => s.packed.some((root) => within(p, root))
  // 借用别处对象库的仓库，只打包自己恢复不出来
  return { has, repo: has(common) && !(await s.deps.fs.exists(path.join(common, 'objects', 'info', 'alternates'))) }
}

/** under：只删子仓库里的这个路径时，只看它里面的改动 */
async function uncommitted(deps: GitDeps, worktree: string, rel: string, dir: string, packed: Packed, under?: string): Promise<SubRepoRisk[]> {
  const parts = (await deps.run(dir, ['status', '--porcelain', '-z', '--untracked-files=all'])).split('\0')
  const files: string[] = []
  const marks: string[] = []
  const unpacked: string[] = []
  const real = await realpathOr(dir)
  const whole = packed.repo && packed.has(real)
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string
    if (entry === '') continue
    const xy = entry.slice(0, 2)
    const file = entry.slice(3)
    if (/[RC]/.test(xy)) i++ // 下一项是改名前的路径
    if (under !== undefined && !within(path.join(real, file), under)) continue
    const st = await fs.lstat(path.join(dir, file)).catch(() => undefined)
    files.push(file)
    marks.push(`${xy} ${file} ${st ? `${st.size} ${st.mtimeMs}` : '-'}`)
    // 删掉的文件、暂存区里另一份内容，只有整个仓库打包了才保得住
    const indexOnly = xy !== '??' && xy[0] !== ' ' && xy[1] !== ' '
    if (!whole && !(st && !indexOnly && packed.has(path.join(real, file)))) unpacked.push(file)
  }
  if (files.length === 0) return []
  const shown = unpacked.length > 0 ? unpacked : files
  // 标识按全部内容算，和打包清单无关：打包期间已打包的文件再改也能发现
  const r = risk(worktree, rel, 'uncommitted', shown.length, shown, marks.sort().join('\n'))
  if (unpacked.length === 0) return [{ ...r, covered: true }]
  return [unpacked.length < files.length ? { ...r, packed: files.length - unpacked.length } : r]
}

interface Scan {
  deps: GitDeps
  repoPath: string
  doomed: readonly string[]
  /** 打包清单里的路径（真实路径） */
  packed: readonly string[]
  /** 整个数据目录也会打包（真实路径，归档时才有） */
  dataDir?: string
  survivors?: Promise<string[]>
}

interface Target {
  /** 要删除的目录（worktree 或清理项） */
  worktree: string
  /** 子仓库相对它的路径 */
  rel: string
  dir: string
  /** 要删除的 worktree 的 git 目录 */
  gitDir?: string
  /** 只删子仓库里的这个路径：提交和 stash 都还在，只看它里面的改动 */
  under?: string
}

async function checkRepo(s: Scan, { worktree, rel, dir, gitDir, under }: Target): Promise<SubRepoRisk[]> {
  const { deps } = s
  // .git 损坏时 git 会一直向上找到外层仓库，看起来是干净的
  const top = (await deps.run(dir, ['rev-parse', '--show-toplevel'])).trim()
  if ((await realpathOr(top)) !== (await realpathOr(dir))) throw new Error('.git 无法识别')
  const common = await realpathOr((await deps.run(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim())
  const packed = await packedIn(s, dir, common)
  const out = await uncommitted(deps, worktree, rel, dir, packed, under)
  if (under !== undefined) return out
  // 仓库数据随这次删除一起没了（独立克隆、子模块），还是留在别处（共用仓库的 worktree）
  const lost = [...s.doomed, ...(gitDir === undefined ? [] : [gitDir])].some((d) => within(common, d))
  const refs = await refsOf(deps, dir)
  const head = await headOf(deps, dir)
  const tips = head ? [head] : []
  if (!lost) {
    const kept = refs.filter((r) => /^refs\/(heads|tags|remotes)\//.test(r.name)).map((r) => r.oid)
    const loose = await onlyIn(deps, dir, tips, kept)
    if (loose.length > 0) out.push(risk(worktree, rel, 'detached', loose.length, await subjects(deps, dir, loose), [...loose].sort().join('\n')))
    return out
  }
  tips.push(...refs.filter((r) => !r.name.startsWith('refs/remotes/') && r.name !== 'refs/stash').map((r) => r.oid))
  const remotes = refs.filter((r) => r.name.startsWith('refs/remotes/')).map((r) => r.oid)
  let only = await onlyIn(deps, dir, tips, remotes)
  if (only.length > 0) {
    s.survivors ??= survivorTips(deps, s.repoPath, s.doomed)
    only = await onlyIn(deps, dir, tips, [...remotes, ...(await s.survivors)])
  }
  const kept = (r: SubRepoRisk): SubRepoRisk => (packed.repo ? { ...r, covered: true } : r)
  if (only.length > 0) out.push(kept(risk(worktree, rel, 'commits', only.length, await subjects(deps, dir, only), [...only].sort().join('\n'))))
  if (refs.some((r) => r.name === 'refs/stash')) {
    const stashes = lines(await deps.run(dir, ['stash', 'list', '--format=%H %gs']))
    if (stashes.length > 0) out.push(kept(risk(worktree, rel, 'stash', stashes.length, stashes.map((l) => l.slice(l.indexOf(' ') + 1)), stashes.join('\n'))))
  }
  return out
}

const failedRisk = (worktree: string, rel: string, e: unknown): SubRepoRisk => risk(worktree, rel, 'error', 0, [errText(e)], errText(e))

/** 清理项外面最近的子仓库；roots 是主仓库与 worktree 根，到那里为止 */
async function enclosingRepo(deps: GitDeps, item: string, roots: readonly string[]): Promise<string | undefined> {
  if (roots.includes(item) || !roots.some((r) => within(item, r))) return undefined
  for (let dir = path.dirname(item); !roots.includes(dir) && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (await deps.fs.exists(path.join(dir, '.git'))) return dir
  }
  return undefined
}

/** 删一个清理项会影响到的子仓库：它自己、它里面的、它所在的 */
async function checkRemoval(s: Scan, item: string, roots: readonly string[], checked: ReadonlySet<string>): Promise<SubRepoRisk[]> {
  if (!(await s.deps.fs.exists(item))) return []
  const real = await realpathOr(item)
  const targets: Target[] = []
  try {
    const outer = await enclosingRepo(s.deps, real, roots)
    if (outer !== undefined) targets.push({ worktree: item, rel: '', dir: outer, under: real })
    if ((await fs.stat(real)).isDirectory()) {
      const self = (await s.deps.fs.exists(path.join(real, '.git'))) ? [''] : []
      for (const rel of [...self, ...(await subReposIn(real, s.deps))]) targets.push({ worktree: item, rel, dir: path.join(real, rel) })
    }
  } catch (e) {
    return [failedRisk(item, '', e)]
  }
  const out: SubRepoRisk[] = []
  // worktree 扫描里已经整个查过的不重复列
  for (const t of targets.filter((x) => !checked.has(x.dir))) {
    try {
      out.push(...(await checkRepo(s, t)))
    } catch (e) {
      out.push(failedRisk(item, t.rel, e))
    }
  }
  return out
}

/**
 * 归档专用（TK-676）：打包项里的符号链接指向会删的内容（且没打包），以及套接字与管道（tar 打不了，复制也会失败）。
 * 每个文件一条，内容变了标识就变。git 不跟踪套接字与管道，worktree 里的不会影响保存改动，不查。
 */
async function archiveOnlyRisks(s: Scan, worktrees: readonly string[]): Promise<SubRepoRisk[]> {
  const out: SubRepoRisk[] = []
  const ownerOf = (p: string): string | undefined => s.doomed.find((d) => within(p, d))
  // 打包的范围：打包清单的项，加上整个数据目录（TK-676 复查）
  const roots = s.dataDir === undefined ? s.packed : [...s.packed, s.dataDir]
  const packedBy = (p: string): boolean => roots.some((root) => within(p, root))
  const special = (owner: string, full: string): void => {
    out.push(risk(owner, '', 'special', 1, [full], full))
  }
  // 不存在的项跳过（归档中途可能已被清理项删掉；缺失的打包项由复制步骤报告）
  const gone = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT'
  // 要删的 worktree（真实路径）：里面的内容只有不会随归档保存、又没打包的才会丢（TK-682）
  const doomedTrees = new Set(await Promise.all(worktrees.map(realpathOr)))
  const split = (o: string): string[] => o.split('\0').filter((f) => f !== '')
  const untrackedCache = new Map<string, Promise<string[]>>()
  /** 要删的 worktree 里未被忽略的未跟踪项（会原样放进 files/，TK-521）。每个 worktree 只查一次。 */
  const untrackedIn = (wt: string): Promise<string[]> => {
    let r = untrackedCache.get(wt)
    if (r === undefined) {
      r = s.deps.run(wt, ['ls-files', '--others', '--exclude-standard', '-z']).then(split)
      untrackedCache.set(wt, r)
    }
    return r
  }
  const savedCache = new Map<string, Promise<Set<string>>>()
  /**
   * 要删的 worktree 里会随归档保存的内容：未被忽略的未跟踪项，加上已跟踪的文件（已提交，或未提交改动的 patch）。
   * 只在有链接指向它时才查（省进程），每个 worktree 只查一次。目录项以 / 结尾（嵌套的仓库）。
   */
  const savedIn = (wt: string): Promise<Set<string>> => {
    let r = savedCache.get(wt)
    if (r === undefined) {
      r = Promise.all([untrackedIn(wt), s.deps.run(wt, ['ls-files', '--cached', '-z']).then(split)]).then(([untracked, cached]) => new Set([...cached, ...untracked]))
      savedCache.set(wt, r)
    }
    return r
  }
  /**
   * 目标在要删的内容里，删掉后内容会丢（链接本身照常保存）：
   * 清理项不在 git 里，没打包就丢；要删的 worktree 里，目标不存在则无内容可丢，目标是文件则看它会不会随归档保存，
   * 目标是目录则逐个文件看，只要有一个不会保存就丢。查不了的抛出，由调用方当作有风险。
   */
  const lostIn = async (owner: string, target: string): Promise<boolean> => {
    if (!doomedTrees.has(owner)) return true
    if (!(await s.deps.fs.exists(target))) return false
    const saved = await savedIn(owner)
    // 路径本身或它的某个上级目录（子仓库）在保存的内容里
    const savedPath = (p: string): boolean => {
      if (saved.has(p)) return true
      const seg = p.split('/')
      return seg.some((_, i) => i > 0 && saved.has(`${seg.slice(0, i).join('/')}/`))
    }
    const unsavedUnder = async (abs: string, rel: string): Promise<boolean> => {
      if (rel !== '' && saved.has(`${rel}/`)) return false
      if (!(await fs.lstat(abs)).isDirectory()) return !savedPath(rel)
      for (const e of await fs.readdir(abs)) {
        if (e === '.git') continue
        if (await unsavedUnder(path.join(abs, e), rel === '' ? e : `${rel}/${e}`)) return true
      }
      return false
    }
    return unsavedUnder(target, path.relative(owner, target).split(path.sep).join('/'))
  }
  /** 链接指向要删的内容、且那内容没打包、会丢：提示（链接本身照常保存） */
  const linkRisk = async (dir: string, full: string): Promise<void> => {
    const raw = await fs.readlink(full).catch((e: unknown) => (gone(e) ? undefined : Promise.reject(e)))
    if (raw === undefined) return
    const target = await realpathOr(path.resolve(dir, raw))
    const owner = ownerOf(target)
    if (owner === undefined || packedBy(target)) return
    if (await lostIn(owner, target)) out.push(risk(owner, '', 'link', 1, [`${full} → ${target}`], `${full}\0${target}`))
  }
  const walk = async (root: string, dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((e: unknown) => (gone(e) ? [] : Promise.reject(e)))
    for (const d of entries) {
      const full = path.join(dir, d.name)
      // 归档复制出来的额外项与未提交改动副本：源头已经扫过，副本里的链接不是新的风险（复查时会出现）
      if (dir === s.dataDir && [EXTRA_ROOT, SAVED_CHANGES_ROOT].includes(d.name)) continue
      if (d.isDirectory()) await walk(root, full)
      else if (d.isSocket() || d.isFIFO()) special(root, full)
      else if (d.isSymbolicLink()) await linkRisk(dir, full)
    }
  }
  for (const root of roots) {
    try {
      const st = await fs.lstat(root).catch((e: unknown) => (gone(e) ? undefined : Promise.reject(e)))
      if (st === undefined) continue
      if (st.isDirectory()) await walk(root, root)
      else if (st.isSocket() || st.isFIFO()) special(root, root)
    } catch (e) {
      out.push(failedRisk(root, '', e))
    }
  }
  // worktree 里未跟踪的链接会随未提交改动保存（TK-521）：目标在要删的内容里且会丢，同样提示
  for (const dir of worktrees) {
    if (!(await s.deps.fs.exists(dir))) continue
    try {
      for (const f of await untrackedIn(dir)) {
        const full = path.join(dir, f)
        if ((await fs.lstat(full).catch(() => undefined))?.isSymbolicLink()) await linkRisk(dir, full)
      }
    } catch (e) {
      out.push(failedRisk(dir, '', e))
    }
  }
  return out
}

/**
 * 扫描 targets（要删的 worktree）和 removals（另外要删的路径，归档清理项）里的子仓库。
 * doomed 是这次操作要删除的全部 worktree（缺省 = targets），它和 removals 里的内容不能算「别处还有」。
 * packed 是归档打包清单里的路径：完整包含在里面的项标 covered。
 * 不存在的目录跳过；没有子仓库时不执行任何 git 命令。
 */
export async function scanSubRepoRisks(repoPath: string, targets: readonly string[], opts: { doomed?: readonly string[]; removals?: readonly string[]; packed?: readonly string[]; dataDir?: string; deps?: GitDeps } = {}): Promise<SubRepoRisk[]> {
  const deps = opts.deps ?? realDeps
  const removals = opts.removals ?? []
  const s: Scan = { deps, repoPath, doomed: await Promise.all([...(opts.doomed ?? targets), ...removals].map(realpathOr)), packed: await Promise.all((opts.packed ?? []).map(realpathOr)), ...(opts.dataDir === undefined ? {} : { dataDir: await realpathOr(opts.dataDir) }) }
  const out: SubRepoRisk[] = []
  const checked = new Set<string>()
  for (const worktree of targets) {
    if (!(await deps.fs.exists(worktree))) continue
    const real = await realpathOr(worktree)
    let rels: string[]
    try {
      rels = await subReposIn(real, deps)
    } catch (e) {
      out.push(failedRisk(worktree, '', e))
      continue
    }
    if (rels.length === 0) continue
    let gitDir: string
    try {
      gitDir = await realpathOr((await deps.run(real, ['rev-parse', '--absolute-git-dir'])).trim())
    } catch (e) {
      out.push(failedRisk(worktree, '', e))
      continue
    }
    for (const rel of rels) {
      checked.add(path.join(real, rel))
      try {
        out.push(...(await checkRepo(s, { worktree, rel, dir: path.join(worktree, rel), gitDir })))
      } catch (e) {
        out.push(failedRisk(worktree, rel, e))
      }
    }
  }
  const roots = await Promise.all([repoPath, ...(opts.doomed ?? targets)].map(realpathOr))
  for (const item of removals) out.push(...(await checkRemoval(s, item, roots, checked)))
  if (opts.packed !== undefined) out.push(...(await archiveOnlyRisks(s, targets)))
  return out
}
