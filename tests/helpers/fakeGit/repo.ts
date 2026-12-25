import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ignoredBy, parseIgnore, type IgnoreRule } from './text'

/**
 * 假 git 的数据模型（TK-576）。`.git` 目录的布局与真 git 相同（HEAD、refs、worktrees/<名字>、MERGE_HEAD、config），
 * 直接读这些文件的被测代码和用例照常工作；只有两处不同：对象存在本进程的内存里，index 是 JSON。
 * 对象按真 git 的格式计算编号，所以同样的内容得到同样的提交号。
 */

export class GitError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly stdout = ''
  ) {
    super(message)
  }
}
export const fatal = (message: string, code = 128): never => {
  throw new GitError(code, `fatal: ${message}\n`)
}

export type ObjectType = 'blob' | 'tree' | 'commit'
export interface TreeFile {
  mode: string
  oid: string
}
export type Tree = Map<string, TreeFile>
export interface IndexEntry extends TreeFile {
  /** 冲突时 1 = 共同祖先，2 = 我方，3 = 对方 */
  stage?: 1 | 2 | 3
}
export interface Commit {
  oid: string
  tree: string
  parents: string[]
  author: string
  committer: string
  message: string
}

const objects = new Map<string, { type: ObjectType; data: Buffer }>()
const trees = new Map<string, Tree>()

export function writeObject(type: ObjectType, data: Buffer): string {
  const oid = createHash('sha1').update(`${type} ${data.length}\0`).update(data).digest('hex')
  if (!objects.has(oid)) objects.set(oid, { type, data })
  return oid
}
export const getObject = (oid: string): { type: ObjectType; data: Buffer } | undefined => objects.get(oid)
export const blobOf = (oid: string): Buffer => objects.get(oid)?.data ?? fatal(`bad object ${oid}`)
export const EMPTY_TREE = writeObject('tree', Buffer.alloc(0))

export interface DirEntry extends TreeFile {
  name: string
  type: ObjectType
}
export function readDir(oid: string): DirEntry[] {
  const data = blobOf(oid)
  const out: DirEntry[] = []
  for (let i = 0; i < data.length; ) {
    const nul = data.indexOf(0, i)
    const [mode = '', ...name] = data.subarray(i, nul).toString().split(' ')
    out.push({ mode: mode.padStart(6, '0'), name: name.join(' '), oid: data.subarray(nul + 1, nul + 21).toString('hex'), type: mode === '40000' ? 'tree' : 'blob' })
    i = nul + 21
  }
  return out
}
/** 展开成 路径 → 文件 */
export function readTree(oid: string): Tree {
  const hit = trees.get(oid)
  if (hit) return hit
  const out: Tree = new Map()
  for (const e of readDir(oid)) {
    if (e.type === 'tree') for (const [p, f] of readTree(e.oid)) out.set(`${e.name}/${p}`, f)
    else out.set(e.name, { mode: e.mode, oid: e.oid })
  }
  trees.set(oid, out)
  return out
}
const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))
export const sortedPaths = (it: Iterable<string>): string[] => [...it].sort(byBytes)

export function writeTree(files: Tree): string {
  const dirs = new Map<string, Tree>()
  const here: { name: string; mode: string; oid: string }[] = []
  for (const [p, f] of files) {
    const i = p.indexOf('/')
    if (i < 0) here.push({ name: p, mode: f.mode, oid: f.oid })
    else {
      const d = p.slice(0, i)
      if (!dirs.has(d)) dirs.set(d, new Map())
      dirs.get(d)?.set(p.slice(i + 1), f)
    }
  }
  for (const [name, sub] of dirs) here.push({ name, mode: '40000', oid: writeTree(sub) })
  const key = (e: { name: string; mode: string }): string => (e.mode === '40000' ? `${e.name}/` : e.name)
  here.sort((a, b) => byBytes(key(a), key(b)))
  return writeObject('tree', Buffer.concat(here.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.oid, 'hex')])))
}

export function writeCommit(c: Omit<Commit, 'oid'>): string {
  return writeObject('commit', Buffer.from([`tree ${c.tree}`, ...c.parents.map((p) => `parent ${p}`), `author ${c.author}`, `committer ${c.committer}`, '', c.message].join('\n')))
}
export function readCommit(oid: string): Commit {
  const o = objects.get(oid)
  if (o?.type !== 'commit') return fatal(`bad object ${oid}`)
  const text = o.data.toString()
  const i = text.indexOf('\n\n')
  const head = text.slice(0, i).split('\n')
  const all = (k: string): string[] => head.filter((l) => l.startsWith(`${k} `)).map((l) => l.slice(k.length + 1))
  return { oid, tree: all('tree')[0] as string, parents: all('parent'), author: all('author')[0] as string, committer: all('committer')[0] as string, message: text.slice(i + 2) }
}
export const commitTime = (c: Commit): number => Number(/ (\d+) [+-]\d{4}$/.exec(c.committer)?.[1])

/** 从 starts 可达、从 excludes 不可达的提交，按 git log 的默认顺序（提交时间从新到旧，子在父前） */
export function walk(starts: readonly string[], excludes: readonly string[] = []): Commit[] {
  const reach = (from: readonly string[]): Set<string> => {
    const seen = new Set<string>()
    const todo = [...from]
    for (let o = todo.pop(); o !== undefined; o = todo.pop()) {
      if (seen.has(o)) continue
      seen.add(o)
      todo.push(...readCommit(o).parents)
    }
    return seen
  }
  const hidden = reach(excludes)
  const queue = [...new Set(starts)].filter((o) => !hidden.has(o)).map(readCommit)
  const seen = new Set(queue.map((c) => c.oid))
  const out: Commit[] = []
  while (queue.length > 0) {
    let at = 0
    queue.forEach((c, i) => void (commitTime(c) > commitTime(queue[at] as Commit) && (at = i)))
    const c = queue.splice(at, 1)[0] as Commit
    out.push(c)
    for (const p of c.parents) {
      if (seen.has(p) || hidden.has(p)) continue
      seen.add(p)
      queue.push(readCommit(p))
    }
  }
  return out
}
export const isAncestor = (a: string, b: string): boolean => a === b || walk([b]).some((c) => c.oid === a)
export function mergeBase(a: string, b: string): string | undefined {
  const inA = new Set(walk([a]).map((c) => c.oid))
  const common = walk([b]).filter((c) => inA.has(c.oid))
  return common.find((c) => !common.some((d) => d.oid !== c.oid && isAncestor(c.oid, d.oid)))?.oid
}

const readText = (p: string): string | undefined => {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return undefined
  }
}
const lstat = (p: string): fs.Stats | undefined => fs.lstatSync(p, { throwIfNoEntry: false })
const isGitDir = (d: string): boolean => lstat(join(d, 'HEAD')) !== undefined && (lstat(join(d, 'refs')) !== undefined || lstat(join(d, 'commondir')) !== undefined)

export interface Untracked {
  path: string
  ignored: boolean
}

export class Repo {
  private constructor(
    /** 这个 worktree 自己的管理目录：主仓库是 .git，其余是 .git/worktrees/<名字> */
    readonly gitDir: string,
    readonly commonDir: string,
    readonly root: string,
    readonly cwd: string,
    readonly env: NodeJS.ProcessEnv
  ) {}

  static open(cwdIn: string, env: NodeJS.ProcessEnv): Repo {
    const cwd = fs.realpathSync(cwdIn)
    for (let d = cwd; ; d = dirname(d)) {
      if (basename(d) === '.git' && isGitDir(d)) return new Repo(d, d, dirname(d), cwd, env)
      const dot = join(d, '.git')
      const st = lstat(dot)
      if (st?.isDirectory() && isGitDir(dot)) return new Repo(dot, dot, d, cwd, env)
      if (st?.isFile()) {
        const target = /^gitdir: (.*)$/m.exec(readText(dot) ?? '')?.[1]
        if (target === undefined) return fatal(`invalid gitfile format: ${dot}`)
        const gitDir = resolve(d, target)
        if (!isGitDir(gitDir)) return fatal(`not a git repository: ${target}`)
        return new Repo(gitDir, resolve(gitDir, (readText(join(gitDir, 'commondir')) ?? '.').trim()), d, cwd, env)
      }
      if (d === dirname(d)) return fatal('not a git repository (or any of the parent directories): .git')
    }
  }
  static at(root: string, env: NodeJS.ProcessEnv): Repo {
    return Repo.open(root, env)
  }

  // ---- 配置 ----
  config(): Map<string, string> {
    const out = new Map<string, string>()
    const load = (text: string | undefined): void => {
      let section = ''
      for (const raw of (text ?? '').split('\n')) {
        const l = raw.trim()
        const s = /^\[([\w.-]+)(?: "(.*)")?\]$/.exec(l)
        if (s) section = `${(s[1] as string).toLowerCase()}.${s[2] === undefined ? '' : `${s[2]}.`}`
        const kv = /^([\w-]+)\s*=\s*(.*)$/.exec(l)
        if (kv) out.set(section + (kv[1] as string).toLowerCase(), (kv[2] as string).replace(/^"(.*)"$/, '$1'))
      }
    }
    if (this.env.GIT_CONFIG_GLOBAL) load(readText(this.env.GIT_CONFIG_GLOBAL))
    load(readText(join(this.commonDir, 'config')))
    return out
  }
  setConfig(key: string, value: string | undefined): boolean {
    const file = join(this.commonDir, 'config')
    const i = key.indexOf('.')
    const j = key.lastIndexOf('.')
    const header = i === j ? `[${key.slice(0, i)}]` : `[${key.slice(0, i)} "${key.slice(i + 1, j)}"]`
    const name = key.slice(j + 1)
    const lines = (readText(file) ?? '').split('\n').filter((l, n, all) => l !== '' || n < all.length - 1)
    let start = lines.indexOf(header)
    if (start < 0) {
      if (value === undefined) return false
      start = lines.push(header) - 1
    }
    let end = lines.findIndex((l, n) => n > start && l.startsWith('['))
    if (end < 0) end = lines.length
    const at = lines.findIndex((l, n) => n > start && n < end && l.trim().toLowerCase().startsWith(`${name.toLowerCase()} =`))
    if (value === undefined) {
      if (at < 0) return false
      lines.splice(at, 1)
    } else if (at < 0) lines.splice(end, 0, `\t${name} = ${value}`)
    else lines[at] = `\t${name} = ${value}`
    fs.writeFileSync(file, `${lines.join('\n')}\n`)
    return true
  }

  // ---- 引用 ----
  private refFile(ref: string): string {
    return join(ref.startsWith('refs/') ? this.commonDir : this.gitDir, ref)
  }
  /** 完整的引用名 → 提交号；符号引用会继续解析 */
  ref(name: string): string | undefined {
    const st = lstat(this.refFile(name))
    const text = st?.isFile() ? readText(this.refFile(name))?.trim() : undefined
    const link = /^ref: (.*)$/.exec(text ?? '')?.[1]
    return link ? this.ref(link) : text || undefined
  }
  setRef(name: string, oid: string): void {
    const f = this.refFile(name)
    // 已有同名「目录」里的引用时不能再建这个引用
    const inner = name.startsWith('refs/') && lstat(f)?.isDirectory() ? this.refs(name)[0] : undefined
    if (inner) fatal(`cannot lock ref '${name}': '${inner}' exists; cannot create '${name}'`)
    try {
      fs.mkdirSync(dirname(f), { recursive: true })
      if (lstat(f)?.isDirectory()) fs.rmdirSync(f)
      fs.writeFileSync(f, `${oid}\n`)
    } catch {
      fatal(`cannot lock ref '${name}': '${name}' conflicts with an existing ref`)
    }
  }
  deleteRef(name: string): void {
    fs.rmSync(this.refFile(name), { force: true })
    // 空目录会挡住同名引用，逐级清掉
    for (let d = dirname(this.refFile(name)); relative(join(this.commonDir, 'refs'), d).includes('/'); d = dirname(d)) {
      if (fs.readdirSync(d).length > 0) break
      fs.rmdirSync(d)
    }
  }
  refs(prefix = 'refs/'): string[] {
    const out: string[] = []
    const visit = (rel: string): void => {
      for (const e of fs.readdirSync(join(this.commonDir, rel), { withFileTypes: true })) {
        const p = `${rel}/${String(e.name)}`
        if (e.isDirectory()) visit(p)
        else if (!p.endsWith('.lock')) out.push(p)
      }
    }
    visit('refs')
    const bare = prefix.replace(/\/$/, '')
    return sortedPaths(out.filter((r) => r === bare || r.startsWith(`${bare}/`)))
  }
  /** HEAD 所在分支的完整引用；游离时 undefined */
  headRef(): string | undefined {
    return /^ref: (.*)$/m.exec(readText(join(this.gitDir, 'HEAD')) ?? '')?.[1]
  }
  branch(): string | undefined {
    return this.headRef()?.replace(/^refs\/heads\//, '')
  }
  head(): string | undefined {
    return this.ref('HEAD')
  }
  /** 移动当前分支（或游离的 HEAD） */
  moveHead(oid: string): void {
    this.setRef(this.headRef() ?? 'HEAD', oid)
  }
  attach(branchRef: string): void {
    fs.writeFileSync(join(this.gitDir, 'HEAD'), `ref: ${branchRef}\n`)
  }
  detach(oid: string): void {
    fs.writeFileSync(join(this.gitDir, 'HEAD'), `${oid}\n`)
  }
  fullRef(name: string): string | undefined {
    const n = name === '@' ? 'HEAD' : name
    if (/^[A-Z_]+$/.test(n) && this.ref(n)) return n
    return [n, `refs/${n}`, `refs/tags/${n}`, `refs/heads/${n}`, `refs/remotes/${n}`, `refs/remotes/${n}/HEAD`].find((r) => r.startsWith('refs/') && this.ref(r) !== undefined)
  }
  upstream(branch: string | undefined): string | undefined {
    const c = this.config()
    const [remote, merge] = [c.get(`branch.${branch}.remote`), c.get(`branch.${branch}.merge`)]
    return remote && merge ? `refs/remotes/${remote}/${merge.replace(/^refs\/heads\//, '')}` : undefined
  }

  /** 解析版本表达式；解析不出来返回 undefined */
  rev(spec: string): string | undefined {
    const colon = /^([^:]*):(.*)$/s.exec(spec)
    if (colon) {
      const base = this.rev(`${colon[1] || 'HEAD'}^{tree}`)
      if (base === undefined) return undefined
      return (colon[2] as string).split('/').filter(Boolean).reduce<string | undefined>((dir, name) => (dir !== undefined && getObject(dir)?.type === 'tree' ? readDir(dir).find((e) => e.name === name)?.oid : undefined), base)
    }
    const m = /^(.*?)((?:~\d*|\^\d+|\^\{\w*\}|\^)*)$/s.exec(spec) as RegExpExecArray
    let name = m[1] as string
    const up = /^(.*)@\{(?:u|upstream)\}$/.exec(name)
    if (up) name = this.upstream(up[1] || this.branch()) ?? ''
    else if (name.includes('@{')) throw new Error(`假 git 不支持 ${spec}`)
    const full = this.fullRef(name)
    let oid = full ? this.ref(full) : undefined
    if (!oid && /^[0-9a-f]{4,40}$/.test(name)) {
      // 真 git 对完整的 40 位编号不检查是否存在
      const hits = name.length === 40 ? [name] : [...objects.keys()].filter((o) => o.startsWith(name))
      oid = hits.length === 1 ? hits[0] : hits.find((o) => objects.get(o)?.type === 'commit')
    }
    for (const op of (m[2] as string).match(/~\d*|\^\d+|\^\{\w*\}|\^/g) ?? []) {
      if (oid === undefined) return undefined
      const type = getObject(oid)?.type
      if (type === undefined) return undefined
      if (op === '^{commit}') oid = type === 'commit' ? oid : undefined
      else if (op === '^{tree}') oid = type === 'commit' ? readCommit(oid).tree : type === 'tree' ? oid : undefined
      else if (op === '^{}' || op === '^0') continue
      else if (op.startsWith('^{')) throw new Error(`假 git 不支持 ${spec}`)
      else if (type !== 'commit') return undefined
      else if (op.startsWith('~')) for (let n = Number(op.slice(1) || 1); n > 0 && oid !== undefined; n--) oid = readCommit(oid).parents[0]
      else oid = readCommit(oid).parents[Number(op.slice(1) || 1) - 1]
    }
    return oid
  }
  commit(spec: string): string {
    return this.rev(`${spec}^{commit}`) ?? fatal(`ambiguous argument '${spec}': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'`)
  }
  headTree(): Tree {
    const h = this.head()
    return h ? readTree(readCommit(h).tree) : new Map()
  }

  // ---- 暂存区 ----
  readIndex(): Map<string, IndexEntry[]> {
    const text = readText(join(this.gitDir, 'index'))
    return new Map(text ? (JSON.parse(text) as [string, IndexEntry[]][]) : [])
  }
  writeIndex(ix: Map<string, IndexEntry[]>): void {
    this.assertUnlocked()
    fs.writeFileSync(join(this.gitDir, 'index'), JSON.stringify(sortedPaths(ix.keys()).map((p) => [p, ix.get(p)])))
  }
  assertUnlocked(): void {
    const lock = join(this.gitDir, 'index.lock')
    if (lstat(lock)) fatal(`Unable to create '${lock}': File exists.\n\nAnother git process seems to be running in this repository`)
  }
  /** 没有冲突的条目 */
  indexTree(ix = this.readIndex()): Tree {
    return new Map([...ix].flatMap(([p, es]) => (es.length === 1 && !es[0]?.stage ? [[p, { mode: (es[0] as IndexEntry).mode, oid: (es[0] as IndexEntry).oid }] as [string, TreeFile]] : [])))
  }
  static toIndex(t: Tree): Map<string, IndexEntry[]> {
    return new Map([...t].map(([p, f]) => [p, [{ mode: f.mode, oid: f.oid }]]))
  }

  // ---- 工作区 ----
  abs(rel: string): string {
    return join(this.root, ...rel.split('/'))
  }
  /** 工作区里的一个文件；不存在或是目录时 undefined */
  workFile(rel: string): TreeFile | undefined {
    let st: fs.Stats | undefined
    try {
      st = lstat(this.abs(rel))
    } catch {
      return undefined // 上级是文件（ENOTDIR）
    }
    if (st?.isSymbolicLink()) return { mode: '120000', oid: writeObject('blob', Buffer.from(fs.readlinkSync(this.abs(rel)))) }
    if (!st?.isFile()) return undefined
    return { mode: st.mode & 0o100 ? '100755' : '100644', oid: writeObject('blob', fs.readFileSync(this.abs(rel))) }
  }
  writeWork(rel: string, f: TreeFile | undefined): void {
    const p = this.abs(rel)
    const old = lstat(p)
    if (old && !old.isDirectory()) fs.rmSync(p)
    if (!f) {
      for (let d = dirname(p); d !== this.root && lstat(d) && fs.readdirSync(d).length === 0; d = dirname(d)) fs.rmdirSync(d)
      return
    }
    fs.mkdirSync(dirname(p), { recursive: true })
    if (f.mode === '120000') fs.symlinkSync(blobOf(f.oid).toString(), p)
    else {
      fs.writeFileSync(p, blobOf(f.oid))
      fs.chmodSync(p, f.mode === '100755' ? 0o755 : 0o644)
    }
  }
  private rulesIn(dir: string): IgnoreRule[] {
    return parseIgnore(readText(join(this.root, dir, '.gitignore')) ?? '', dir)
  }
  /** 未跟踪的文件；含 .git 的子目录算一项（以 / 结尾），与真 git 一样不进去看 */
  untracked(tracked: ReadonlySet<string>): Untracked[] {
    const out: Untracked[] = []
    const visit = (dir: string, inherited: readonly IgnoreRule[], parentIgnored: boolean): void => {
      const rules = [...inherited, ...this.rulesIn(dir)]
      for (const e of fs.readdirSync(join(this.root, dir), { withFileTypes: true })) {
        const p = dir === '' ? String(e.name) : `${dir}/${String(e.name)}`
        if (String(e.name) === '.git') continue
        const ignored = parentIgnored || ignoredBy(rules, p, e.isDirectory())
        if (e.isDirectory()) {
          if (lstat(join(this.root, p, '.git'))) out.push({ path: `${p}/`, ignored })
          else visit(p, rules, ignored)
        } else if (!tracked.has(p)) out.push({ path: p, ignored })
      }
    }
    visit('', parseIgnore(readText(join(this.commonDir, 'info/exclude')) ?? '', ''), false)
    const order = new Map(sortedPaths(out.map((u) => u.path)).map((p, i) => [p, i]))
    return out.sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0))
  }
  isIgnored(rel: string): boolean {
    let rules = parseIgnore(readText(join(this.commonDir, 'info/exclude')) ?? '', '')
    const parts = rel.replace(/\/$/, '').split('/')
    for (let i = 0; i < parts.length; i++) {
      rules = [...rules, ...this.rulesIn(parts.slice(0, i).join('/'))]
      const p = parts.slice(0, i + 1).join('/')
      if (ignoredBy(rules, p, i < parts.length - 1 || rel.endsWith('/') || (lstat(this.abs(p))?.isDirectory() ?? false))) return true
    }
    return false
  }
  /** 命令行上的路径 → 相对仓库根目录，根目录为空串 */
  toRel(p: string): string {
    const full = resolve(this.cwd, p)
    let rel = relative(this.root, full)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      try {
        rel = relative(this.root, join(fs.realpathSync(dirname(full)), basename(full)))
      } catch {
        // 按原样报错
      }
    }
    if (rel.startsWith('..') || isAbsolute(rel)) return fatal(`${p}: '${p}' is outside repository at '${this.root}'`)
    return rel.split(sep).join('/')
  }

  // ---- worktree ----
  worktrees(): { path: string; gitDir: string }[] {
    const admin = join(this.commonDir, 'worktrees')
    const names = lstat(admin) ? sortedPaths(fs.readdirSync(admin)) : []
    return [
      { path: dirname(this.commonDir), gitDir: this.commonDir },
      ...names.flatMap((n) => {
        const file = readText(join(admin, n, 'gitdir'))?.trim()
        return file ? [{ path: dirname(file), gitDir: join(admin, n) }] : []
      })
    ]
  }
  headOf(gitDir: string): { branch?: string; oid?: string } {
    const text = (readText(join(gitDir, 'HEAD')) ?? '').trim()
    const ref = /^ref: (.*)$/.exec(text)?.[1]
    const oid = ref ? this.ref(ref) : text
    return { ...(ref ? { branch: ref } : {}), ...(oid ? { oid } : {}) }
  }
  /** 分支检出在哪个 worktree */
  checkedOutAt(branchRef: string): string | undefined {
    return this.worktrees().find((w) => this.headOf(w.gitDir).branch === branchRef)?.path
  }
}
