import fs from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { blobOf, commitTime, EMPTY_TREE, fatal, getObject, GitError, isAncestor, mergeBase, readCommit, readDir, readTree, Repo, sortedPaths, walk, writeCommit, writeObject, writeTree, type Commit, type IndexEntry, type Tree, type TreeFile } from './repo'
import { countChanges, hunks, isBinary, merge3, quotePath, splitLines } from './text'

/**
 * 假 git 的子命令（TK-576）。只实现被测代码和用例用到的命令与参数；没见过的一律抛错（unsupported），
 * 不猜着给结果。输出与真 git 逐字比较的用例见 tests/main/git/fakeGit.test.ts，扩充命令时在那里加一条。
 */

export interface GitResult {
  code: number
  stdout: string | Buffer
  stderr: string
}
const unsupported = (args: readonly string[]): never => {
  throw new Error(`假 git 不支持：git ${args.join(' ')}。在 tests/helpers/fakeGit/commands.ts 补上并加对照用例，或把用例放进耗时测试组`)
}

interface Flags {
  has: (...names: string[]) => boolean
  get: (...names: string[]) => string | undefined
  rest: string[]
  /** `--` 之后的部分；没有 `--` 时 undefined */
  paths: string[] | undefined
}
/** 解析参数：spec 列出允许的开关，以 = 结尾的带值（`-m x`、`--format=x` 两种写法都认），以 [=] 结尾的值可省略 */
function parse(args: readonly string[], spec: string): Flags {
  const known = new Map(spec.split(' ').filter(Boolean).map((s): [string, boolean | 'optional'] => (s.endsWith('[=]') ? [s.slice(0, -3), 'optional'] : [s.replace(/=$/, ''), s.endsWith('=')])))
  const on = new Set<string>()
  const values = new Map<string, string>()
  const rest: string[] = []
  let paths: string[] | undefined
  for (let i = 1; i < args.length; i++) {
    const a = args[i] as string
    if (a === '--') {
      paths = args.slice(i + 1)
      break
    }
    if (a === '--end-of-options') {
      const j = args.indexOf('--', i)
      rest.push(...args.slice(i + 1, j < 0 ? undefined : j))
      if (j >= 0) paths = args.slice(j + 1)
      break
    }
    if (!a.startsWith('-') || a === '-') {
      rest.push(a)
      continue
    }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1
    const name = eq > 0 ? a.slice(0, eq) : a
    const takes = known.get(name)
    if (takes === undefined) {
      const n = /^-n?(\d+)$/.exec(a)
      if (n && known.has('-n')) values.set('-n', n[1] as string)
      // 合写的短开关，如 -am、-qm
      else if (/^-[a-z]{2,}$/.test(a) && [...a.slice(1)].every((c) => known.has(`-${c}`))) {
        for (const c of a.slice(1)) {
          if (known.get(`-${c}`)) values.set(`-${c}`, args[++i] as string)
          else on.add(`-${c}`)
        }
      } else return unsupported(args)
    } else if (!takes || (takes === 'optional' && eq < 0)) {
      if (eq > 0) return unsupported(args)
      on.add(name)
    } else values.set(name, eq > 0 ? a.slice(eq + 1) : (args[++i] as string))
  }
  return { has: (...n) => n.some((x) => on.has(x)), get: (...n) => n.map((x) => values.get(x)).find((x) => x !== undefined), rest, paths }
}

/** 路径参数 → 匹配函数；目录匹配它下面的全部文件 */
function pathMatcher(r: Repo, specs: readonly string[], literal: boolean): (p: string) => boolean {
  if (specs.length === 0) return () => true
  if (!literal && specs.some((s) => /[*?[]|^:/.test(s))) throw new Error(`假 git 不支持路径通配：${specs.join(' ')}`)
  const rels = specs.map((s) => r.toRel(s))
  return (p) => rels.some((s) => s === '' || p === s || p.startsWith(`${s}/`))
}
const same = (a: TreeFile | undefined, b: TreeFile | undefined): boolean => a?.oid === b?.oid && a?.mode === b?.mode

interface Delta {
  path: string
  a?: TreeFile
  b?: TreeFile
  /** 改名时的旧路径与相似度 */
  from?: string
  score?: number
}
function compare(a: Tree, b: Tree): Delta[] {
  return sortedPaths(new Set([...a.keys(), ...b.keys()])).flatMap((path): Delta[] => {
    const [x, y] = [a.get(path), b.get(path)]
    return same(x, y) ? [] : [{ path, ...(x ? { a: x } : {}), ...(y ? { b: y } : {}) }]
  })
}
/** 改名识别：先认内容相同的，再认一半以上相同的 */
function withRenames(list: Delta[]): Delta[] {
  const gone = list.filter((d) => d.a && !d.b)
  const out = list.filter((d) => d.a && d.b)
  const similarity = (x: Buffer, y: Buffer): number => {
    if (x.equals(y)) return 100
    if (x.length === 0 || y.length === 0 || isBinary(x) || isBinary(y)) return 0
    const left = new Map<string, number>()
    for (const l of splitLines(x.toString())) left.set(l, (left.get(l) ?? 0) + 1)
    let common = 0
    for (const l of splitLines(y.toString())) {
      const n = left.get(l) ?? 0
      if (n > 0) {
        common += Buffer.byteLength(l)
        left.set(l, n - 1)
      }
    }
    return Math.floor((common * 100) / Math.max(x.length, y.length))
  }
  const added = list.filter((d) => !d.a)
  const pairs = added.flatMap((d) => gone.map((g) => ({ d, g, score: similarity(blobOf((g.a as TreeFile).oid), blobOf((d.b as TreeFile).oid)) }))).filter((p) => p.score >= 50)
  pairs.sort((p, q) => q.score - p.score || Number(basename(q.d.path) === basename(q.g.path)) - Number(basename(p.d.path) === basename(p.g.path)))
  const used = new Set<Delta>()
  for (const { d, g, score } of pairs) {
    if (used.has(d) || used.has(g)) continue
    used.add(d)
    used.add(g)
    out.push({ path: d.path, a: g.a as TreeFile, b: d.b as TreeFile, from: g.path, score })
  }
  out.push(...added.filter((d) => !used.has(d)), ...gone.filter((g) => !used.has(g)))
  const order = new Map(sortedPaths(out.map((d) => d.path)).map((p, i) => [p, i]))
  return out.sort((x, y) => (order.get(x.path) ?? 0) - (order.get(y.path) ?? 0))
}
const letter = (d: Delta): string => (d.from !== undefined ? 'R' : !d.a ? 'A' : !d.b ? 'D' : (d.a.mode === '120000') !== (d.b.mode === '120000') ? 'T' : 'M')

interface Format {
  mode: 'patch' | 'name-only' | 'name-status' | 'numstat' | 'stat' | 'shortstat' | 'raw' | 'none'
  z: boolean
  quote: (p: string) => string
}
/** 提交、合并后的摘要：--stat 加新增与删除的文件 */
const summary = (list: readonly Delta[], quote: (p: string) => string, mode: 'stat' | 'shortstat' = 'stat'): string =>
  render(list, { mode, z: false, quote }) +
  list
    .map((d) => {
      if (d.from !== undefined) return ` rename ${renameName(d.from, d.path)} (${d.score}%)\n`
      if (!d.a || !d.b) return ` ${d.a ? 'delete' : 'create'} mode ${(d.a ?? d.b)?.mode} ${quote(d.path)}\n`
      return d.a.mode === d.b.mode ? '' : ` mode change ${d.a.mode} => ${d.b.mode} ${quote(d.path)}\n`
    })
    .join('')
/** 改名的简写：`src/{a.ts => b.ts}` */
function renameName(from: string, to: string): string {
  let head = 0
  for (let i = 0; i < from.length && from[i] === to[i]; i++) if (from[i] === '/') head = i + 1
  let tail = 0
  for (let i = 1; from.length - i >= Math.max(0, head - 1) && to.length - i >= Math.max(0, head - 1) && from.at(-i) === to.at(-i); i++) if (from.at(-i) === '/') tail = i
  const mid = (s: string): string => (s.length - tail > head ? s.slice(head, s.length - tail) : '')
  return head + tail === 0 ? `${from} => ${to}` : `${from.slice(0, head)}{${mid(from)} => ${mid(to)}}${tail === 0 ? '' : from.slice(-tail)}`
}
function render(list: readonly Delta[], f: Format): string {
  const end = f.z ? '\0' : '\n'
  const name = (p: string): string => (f.z ? p : f.quote(p))
  const text = (x: TreeFile | undefined): Buffer => (x ? blobOf(x.oid) : Buffer.alloc(0))
  const counts = (d: Delta): { added: number; removed: number } | undefined => (isBinary(text(d.a)) || isBinary(text(d.b)) ? undefined : countChanges(text(d.a).toString(), text(d.b).toString()))
  const status = (d: Delta): string => letter(d) + (d.score === undefined ? '' : String(d.score).padStart(3, '0'))
  const names = (d: Delta, tab: string): string => (d.from === undefined ? '' : name(d.from) + tab) + name(d.path)
  switch (f.mode) {
    case 'none':
      return ''
    case 'name-only':
      return list.map((d) => name(d.path) + end).join('')
    case 'name-status':
      return list.map((d) => status(d) + (f.z ? '\0' : '\t') + names(d, f.z ? '\0' : '\t') + end).join('')
    case 'raw': {
      const none = '0'.repeat(40)
      return list.map((d) => `:${d.a?.mode ?? '000000'} ${d.b?.mode ?? '000000'} ${d.a?.oid ?? none} ${d.b?.oid ?? none} ${status(d)}${f.z ? '\0' : '\t'}${names(d, f.z ? '\0' : '\t')}${end}`).join('')
    }
    case 'numstat':
      return list.map((d) => `${counts(d)?.added ?? '-'}\t${counts(d)?.removed ?? '-'}\t${name(d.path)}${end}`).join('')
    case 'stat':
    case 'shortstat': {
      if (list.length === 0) return ''
      const rows = list.map((d) => ({ n: d.from === undefined ? name(d.path) : renameName(d.from, d.path), c: counts(d), d }))
      const w = Math.max(...rows.map((x) => x.n.length))
      const most = Math.max(...rows.map((x) => (x.c ? x.c.added + x.c.removed : 0)))
      const digits = Math.max(String(most).length, rows.some((x) => !x.c) ? 3 : 0)
      const room = 80 - w - digits - 6
      if (f.mode === 'stat' && (room < 10 || rows.some((x) => /[^\x20-\x7e]/.test(x.n)))) throw new Error('假 git 的 --stat 不支持很长或非 ASCII 的文件名')
      const scale = (n: number): number => (most <= room ? n : n === 0 ? 0 : 1 + Math.floor((n * (room - 1)) / most))
      const bar = ({ added, removed }: { added: number; removed: number }): string => {
        let total = scale(added + removed)
        if (most > room && total < 2 && added > 0 && removed > 0) total = 2
        const plus = added < removed ? scale(added) : total - scale(removed)
        return '+'.repeat(plus) + '-'.repeat(total - plus)
      }
      const sum = (k: 'added' | 'removed'): number => rows.reduce((n, x) => n + (x.c?.[k] ?? 0), 0)
      const part = (n: number, word: string, sign: string): string => (n > 0 ? `, ${n} ${word}${n === 1 ? '' : 's'}(${sign})` : '')
      const tail = sum('added') + sum('removed') === 0 ? ', 0 insertions(+), 0 deletions(-)' : part(sum('added'), 'insertion', '+') + part(sum('removed'), 'deletion', '-')
      const row = (x: (typeof rows)[number]): string => {
        const n = x.c ? x.c.added + x.c.removed : 0
        return ` ${x.n.padEnd(w)} | ${x.c ? `${String(n).padStart(digits)}${n > 0 ? ' ' : ''}${bar(x.c)}` : `${'Bin'.padStart(digits)} ${text(x.d.a).length} -> ${text(x.d.b).length} bytes`}\n`
      }
      return `${f.mode === 'stat' ? rows.map(row).join('') : ''} ${rows.length} file${rows.length === 1 ? '' : 's'} changed${tail}\n`
    }
    case 'patch':
      return list
        .map((d) => {
          const [x, y] = [text(d.a), text(d.b)]
          const short = (t: TreeFile | undefined): string => (t ? t.oid.slice(0, 7) : '0000000')
          const from = d.from ?? d.path
          let s = `diff --git ${f.quote(`a/${from}`)} ${f.quote(`b/${d.path}`)}\n`
          if (!d.a) s += `new file mode ${d.b?.mode}\n`
          else if (!d.b) s += `deleted file mode ${d.a.mode}\n`
          else if (d.a.mode !== d.b.mode) s += `old mode ${d.a.mode}\nnew mode ${d.b.mode}\n`
          if (d.from) s += `similarity index ${d.score}%\nrename from ${f.quote(d.from)}\nrename to ${f.quote(d.path)}\n`
          if (d.a?.oid === d.b?.oid) return s
          s += `index ${short(d.a)}..${short(d.b)}${d.a && d.b && d.a.mode === d.b.mode ? ` ${d.a.mode}` : ''}\n`
          const [left, right] = [d.a ? f.quote(`a/${from}`) : '/dev/null', d.b ? f.quote(`b/${d.path}`) : '/dev/null']
          if (isBinary(x) || isBinary(y)) return `${s}Binary files ${left} and ${right} differ\n`
          const body = hunks(x.toString(), y.toString())
          // 路径里有空格时真 git 在后面补一个制表符
          const tab = (p: string): string => (p.includes(' ') ? `${p}\t` : p)
          return body === '' ? s : `${s}--- ${tab(left)}\n+++ ${tab(right)}\n${body}`
        })
        .join('')
  }
}
const DIFF_FLAGS = '--name-only --name-status --numstat --stat --raw -z --no-renames -M --no-ext-diff --no-textconv --no-color --no-abbrev --binary --src-prefix= --dst-prefix='
function formatOf(f: Flags, quote: (p: string) => string, fallback: Format['mode'] = 'patch'): Format {
  if ((f.get('--src-prefix') ?? 'a/') !== 'a/' || (f.get('--dst-prefix') ?? 'b/') !== 'b/') throw new Error('假 git 只支持 a/ b/ 前缀')
  const mode = (['name-only', 'name-status', 'numstat', 'stat', 'raw'] as const).find((m) => f.has(`--${m}`)) ?? fallback
  return { mode, z: f.has('-z'), quote }
}

const identity = (r: Repo, who: 'AUTHOR' | 'COMMITTER'): string => {
  const c = r.config()
  // 没有另指全局配置时，当作本机配好了身份（真 git 会读用户的全局配置）
  const fallback = r.env.GIT_CONFIG_GLOBAL === undefined
  const name = r.env[`GIT_${who}_NAME`] || c.get('user.name') || (fallback ? 'test' : undefined)
  const email = r.env[`GIT_${who}_EMAIL`] || c.get('user.email') || (fallback ? 'test@example.invalid' : undefined)
  if (!name || !email) throw new GitError(128, `${who === 'AUTHOR' ? 'Author' : 'Committer'} identity unknown\n\n*** Please tell me who you are.\n\nRun\n\n  git config --global user.email "you@example.com"\n  git config --global user.name "Your Name"\n\nfatal: unable to auto-detect email address\n`)
  const offset = -new Date().getTimezoneOffset()
  const zone = `${offset < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}${String(Math.abs(offset) % 60).padStart(2, '0')}`
  return `${name} <${email}> ${r.env[`GIT_${who}_DATE`] ?? `${Math.floor(Date.now() / 1000)} ${zone}`}`
}
const cleanMessage = (m: string): string => `${m.split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '')}\n`
const subject = (m: string): string => m.replace(/^\n+/, '').split('\n\n')[0]?.trimEnd().replace(/\n/g, ' ') ?? ''
const state = (r: Repo, name: string): string => join(r.gitDir, name)
const readState = (r: Repo, name: string): string | undefined => (fs.existsSync(state(r, name)) ? fs.readFileSync(state(r, name), 'utf8') : undefined)
const clearMerge = (r: Repo): void => ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'].forEach((n) => fs.rmSync(state(r, n), { force: true }))

/** 真 git 会执行钩子；假的不能启动脚本，遇到就报错而不是跳过 */
function assertNoHook(r: Repo, names: readonly string[]): void {
  const dir = r.config().get('core.hookspath')
  for (const n of names) {
    const p = resolve(r.root, dir ?? join(r.commonDir, 'hooks'), n)
    if (fs.existsSync(p) && fs.statSync(p).mode & 0o100) throw new Error(`假 git 不能执行钩子 ${n}，请把用例放进耗时测试组`)
  }
}

/** 从 from 切到 to：先确认不会盖掉没提交的改动，再改工作区和暂存区 */
function checkoutTree(r: Repo, from: Tree, to: Tree, what: 'checkout' | 'merge'): void {
  const index = r.readIndex()
  const deltas = compare(from, to)
  const dirty: string[] = []
  const clobber: string[] = []
  for (const d of deltas) {
    const staged = index.get(d.path)?.[0]
    const work = r.workFile(d.path)
    if (d.a || staged) {
      if (!same(staged, d.b) && (!same(staged, d.a) || (work !== undefined && !same(work, staged)))) dirty.push(d.path)
    } else if (work && !same(work, d.b)) clobber.push(d.path)
  }
  const list = (l: string[]): string => l.map((p) => `\t${p}\n`).join('')
  const before = what === 'merge' ? 'merge' : 'switch branches'
  if (dirty.length > 0) throw new GitError(what === 'merge' ? 2 : 1, `error: Your local changes to the following files would be overwritten by ${what}:\n${list(dirty)}Please commit your changes or stash them before you ${before}.\nAborting\n`)
  if (clobber.length > 0) throw new GitError(what === 'merge' ? 2 : 1, `error: The following untracked working tree files would be overwritten by ${what}:\n${list(clobber)}Please move or remove them before you ${before}.\nAborting\n`)
  r.assertUnlocked()
  for (const d of deltas) if (!d.b) r.writeWork(d.path, undefined)
  for (const d of deltas) {
    if (d.b) {
      if (!same(r.workFile(d.path), d.b)) r.writeWork(d.path, d.b)
      index.set(d.path, [d.b])
    } else index.delete(d.path)
  }
  r.writeIndex(index)
}

const quoteOf = (r: Repo): ((p: string) => string) => {
  const unicode = r.config().get('core.quotepath') !== 'false'
  return (p) => quotePath(p, unicode)
}

function status(r: Repo, args: readonly string[], literal: boolean): string {
  const f = parse(args, '--porcelain[=] -z --untracked-files= --branch')
  const v2 = f.get('--porcelain') === 'v2'
  const match = pathMatcher(r, [...f.rest, ...(f.paths ?? [])], literal)
  const quote = quoteOf(r)
  const z = f.has('-z')
  const head = r.headTree()
  const index = r.readIndex()
  const lines: string[] = []
  const staged = new Map(withRenames(compare(head, new Map([...r.indexTree(index)])).filter((d) => !index.get(d.path)?.[0]?.stage)).map((d) => [d.path, d]))
  const conflicts: Record<string, string> = { '1,2,3': 'UU', '2,3': 'AA', '1,2': 'UD', '1,3': 'DU', '1': 'DD', '2': 'AU', '3': 'UA' }
  const none = '0'.repeat(40)
  for (const p of sortedPaths(new Set([...staged.keys(), ...index.keys()])).filter(match)) {
    const entries = index.get(p) ?? []
    const work = r.workFile(p)
    if (entries[0]?.stage) {
      const xy = conflicts[entries.map((e) => e.stage).join(',')] as string
      const st = (n: number): IndexEntry | undefined => entries.find((e) => e.stage === n)
      lines.push(v2 ? `u ${xy} N... ${[1, 2, 3].map((n) => st(n)?.mode ?? '000000').join(' ')} ${work?.mode ?? '000000'} ${[1, 2, 3].map((n) => st(n)?.oid ?? none).join(' ')} ${quote(p)}` : `${xy} ${z ? p : quote(p)}`)
      continue
    }
    const d = staged.get(p)
    const x = d ? letter(d) : ' '
    const cur = entries[0]
    const y = !cur ? ' ' : !work ? 'D' : same(work, cur) ? ' ' : 'M'
    if (x === ' ' && y === ' ') continue
    if (v2) {
      const xy = `${x}${y}`.replace(/ /g, '.')
      const h = d ? d.a : head.get(p)
      const mid = `N... ${h?.mode ?? '000000'} ${cur?.mode ?? '000000'} ${work && cur ? work.mode : '000000'} ${h?.oid ?? none} ${cur?.oid ?? none}`
      lines.push(d?.from ? `2 ${xy} ${mid} R${d.score} ${quote(p)}\t${quote(d.from)}` : `1 ${xy} ${mid} ${quote(p)}`)
    } else if (d?.from) lines.push(z ? `${x}${y} ${p}\0${d.from}` : `${x}${y} ${spaced(quote(d.from))} -> ${spaced(quote(p))}`)
    else lines.push(`${x}${y} ${z ? p : spaced(quote(p))}`)
  }
  const mode = f.get('--untracked-files') ?? 'normal'
  if (mode !== 'no') {
    const tracked = new Set(index.keys())
    const dirs = new Set([...tracked].flatMap((p) => p.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'))))
    const shown = new Set<string>()
    for (const u of r.untracked(tracked)) {
      if (u.ignored || !match(u.path.replace(/\/$/, ''))) continue
      let p = u.path
      // normal：整个目录都没跟踪时只列目录
      if (mode === 'normal') {
        const parts = u.path.replace(/\/$/, '').split('/')
        const top = parts.slice(0, -1).findIndex((_, i) => !dirs.has(parts.slice(0, i + 1).join('/')))
        if (top >= 0) p = `${parts.slice(0, top + 1).join('/')}/`
      }
      shown.add(p)
    }
    for (const p of shown) lines.push(`${v2 ? '?' : '??'} ${z ? p : v2 ? quote(p) : spaced(quote(p))}`)
  }
  if (v2 && f.has('--branch')) {
    const up = r.upstream(r.branch())
    const upOid = up ? r.ref(up) : undefined
    const h = r.head()
    const info = [`# branch.oid ${h ?? '(initial)'}`, `# branch.head ${r.branch() ?? '(detached)'}`]
    if (up) info.push(`# branch.upstream ${up.replace('refs/remotes/', '')}`)
    if (upOid && h) info.push(`# branch.ab +${walk([h], [upOid]).length} -${walk([upOid], [h]).length}`)
    lines.unshift(...info)
  }
  return lines.map((l) => l + (z ? '\0' : '\n')).join('')
}
/** 短格式状态里带空格的路径也加引号 */
const spaced = (p: string): string => (p.includes(' ') && !p.startsWith('"') ? `"${p}"` : p)

interface MergeOutcome {
  index: Map<string, IndexEntry[]>
  work: Map<string, TreeFile | undefined>
  log: string
  conflicts: string[]
}
function mergeTrees(base: Tree, ours: Tree, theirs: Tree, labels: { ours: string; theirs: string }): MergeOutcome {
  const out: MergeOutcome = { index: new Map(), work: new Map(), log: '', conflicts: [] }
  const all = sortedPaths(new Set([...base.keys(), ...ours.keys(), ...theirs.keys()]))
  for (const p of all) {
    const [o, a, b] = [base.get(p), ours.get(p), theirs.get(p)]
    const pick = same(a, b) || same(b, o) ? a : same(a, o) ? b : null
    if (pick !== null) {
      if (pick) out.index.set(p, [pick])
      if (!same(pick, a)) out.work.set(p, pick)
      continue
    }
    const stages = ([[1, o], [2, a], [3, b]] as const).flatMap(([stage, x]): IndexEntry[] => (x ? [{ ...x, stage }] : []))
    const conflict = (msg: string, file: TreeFile): void => {
      out.index.set(p, stages)
      out.work.set(p, file)
      out.conflicts.push(p)
      out.log += msg
    }
    if (!a || !b) {
      const [gone, kept] = a ? [labels.theirs, labels.ours] : [labels.ours, labels.theirs]
      conflict(`CONFLICT (modify/delete): ${p} deleted in ${gone} and modified in ${kept}.  Version ${kept} of ${p} left in tree.\n`, (a ?? b) as TreeFile)
      continue
    }
    const [bo, ba, bb] = [o ? blobOf(o.oid) : Buffer.alloc(0), blobOf(a.oid), blobOf(b.oid)]
    out.log += `Auto-merging ${p}\n`
    const mode = o && a.mode === o.mode ? b.mode : a.mode
    const kind = o ? 'content' : 'add/add'
    if ([bo, ba, bb].some(isBinary)) {
      out.log = `${out.log.replace(/Auto-merging [^\n]*\n$/, '')}warning: Cannot merge binary files: ${p} (${labels.ours} vs. ${labels.theirs})\nAuto-merging ${p}\n`
      conflict(`CONFLICT (${kind}): Merge conflict in ${p}\n`, a)
      continue
    }
    const m = merge3(bo.toString(), ba.toString(), bb.toString(), labels)
    const file = { mode, oid: writeObject('blob', Buffer.from(m.text)) }
    if (m.conflict) conflict(`CONFLICT (${kind}): Merge conflict in ${p}\n`, file)
    else {
      out.index.set(p, [file])
      if (!same(file, a)) out.work.set(p, file)
    }
  }
  for (const p of out.index.keys()) if (all.some((q) => out.index.has(q) && q.startsWith(`${p}/`))) throw new Error('假 git 不支持文件与目录冲突的合并')
  return out
}

function merge(r: Repo, args: readonly string[]): GitResult | string {
  const f = parse(args, '--abort --ff-only --no-ff --no-commit --no-edit -q --quiet -m=')
  const quiet = f.has('-q', '--quiet')
  if (f.has('--abort')) {
    if (readState(r, 'MERGE_HEAD') === undefined) return fatal('There is no merge to abort (MERGE_HEAD missing).')
    const head = r.headTree()
    const index = r.readIndex()
    for (const p of new Set([...index.keys(), ...head.keys()])) {
      const e = index.get(p)
      if (e?.length === 1 && !e[0]?.stage && same(e[0], head.get(p))) continue
      r.writeWork(p, head.get(p))
    }
    r.writeIndex(Repo.toIndex(head))
    clearMerge(r)
    return ''
  }
  const name = f.rest[0] ?? fatal('No remote for the current branch.')
  if (f.rest.length > 1) return unsupported(args)
  const theirs = r.rev(`${name}^{commit}`)
  if (!theirs) throw new GitError(1, `merge: ${name} - not something we can merge\n`)
  if (readState(r, 'MERGE_HEAD') !== undefined) return fatal('You have not concluded your merge (MERGE_HEAD exists).\nPlease, commit your changes before you merge.')
  const head = r.head() ?? fatal('假 git 不支持在没有提交的分支上合并')
  if (isAncestor(theirs, head)) return quiet ? '' : 'Already up to date.\n'
  const canFf = isAncestor(head, theirs)
  const ours = readTree(readCommit(head).tree)
  const incoming = readTree(readCommit(theirs).tree)
  if (canFf && !f.has('--no-ff')) {
    checkoutTree(r, ours, incoming, 'merge')
    assertNoHook(r, ['post-merge'])
    r.moveHead(theirs)
    return quiet ? '' : `Updating ${head.slice(0, 7)}..${theirs.slice(0, 7)}\nFast-forward\n${summary(withRenames(compare(ours, incoming)), quoteOf(r))}`
  }
  if (f.has('--ff-only')) throw new GitError(128, `${DIVERGED}fatal: Not possible to fast-forward, aborting.\n`)
  const index = r.readIndex()
  const stagedDirty = compare(ours, r.indexTree(index)).map((d) => d.path)
  if (stagedDirty.length > 0) throw new GitError(2, `error: Your local changes to the following files would be overwritten by merge:\n  ${stagedDirty.join(' ')}\nMerge with strategy ort failed.\n`)
  const base = mergeBase(head, theirs)
  if (!base) return fatal('refusing to merge unrelated histories')
  const m = mergeTrees(readTree(readCommit(base).tree), ours, incoming, { ours: 'HEAD', theirs: name })
  const dirty = [...m.work.keys()].filter((p) => ours.has(p) && !same(r.workFile(p), ours.get(p)) && r.workFile(p) !== undefined)
  const clobber = [...m.work.keys()].filter((p) => !ours.has(p) && m.work.get(p) && r.workFile(p) !== undefined)
  const tabbed = (l: string[]): string => l.map((p) => `\t${p}\n`).join('')
  if (dirty.length > 0) throw new GitError(2, `error: Your local changes to the following files would be overwritten by merge:\n${tabbed(dirty)}Please commit your changes or stash them before you merge.\nAborting\nMerge with strategy ort failed.\n`)
  if (clobber.length > 0) throw new GitError(2, `error: The following untracked working tree files would be overwritten by merge:\n${tabbed(clobber)}Please move or remove them before you merge.\nAborting\nMerge with strategy ort failed.\n`)
  r.assertUnlocked()
  for (const [p, file] of m.work) r.writeWork(p, file)
  r.writeIndex(m.index)
  const isBranch = r.ref(`refs/heads/${name}`) !== undefined
  const into = r.branch() ?? 'HEAD'
  const message = f.get('-m') ?? `Merge ${isBranch ? 'branch' : r.ref(`refs/remotes/${name}`) ? 'remote-tracking branch' : 'commit'} '${name}'${into === 'master' || into === 'main' ? '' : ` into ${into}`}`
  if (m.conflicts.length > 0 || f.has('--no-commit')) {
    fs.writeFileSync(state(r, 'MERGE_HEAD'), `${theirs}\n`)
    fs.writeFileSync(state(r, 'MERGE_MODE'), f.has('--no-ff') ? 'no-ff' : '')
    fs.writeFileSync(state(r, 'MERGE_MSG'), `${message}\n${m.conflicts.length > 0 ? `\n# Conflicts:\n${m.conflicts.map((p) => `#\t${p}\n`).join('')}` : ''}`)
    if (m.conflicts.length > 0) throw new GitError(1, '', `${m.log}Automatic merge failed; fix conflicts and then commit the result.\n`)
    return { code: 0, stdout: m.log, stderr: 'Automatic merge went well; stopped before committing as requested\n' }
  }
  assertNoHook(r, ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge'])
  const tree = writeTree(r.indexTree(m.index))
  r.moveHead(writeCommit({ tree, parents: [head, theirs], author: identity(r, 'AUTHOR'), committer: identity(r, 'COMMITTER'), message: cleanMessage(message) }))
  return quiet ? '' : `${m.log}Merge made by the 'ort' strategy.\n${summary(withRenames(compare(ours, readTree(tree))), quoteOf(r))}`
}

/** 变基当前分支：逐个提交重放（合并提交不要、变空的丢掉）。做到一半的状态只记恢复要用的。 */
function rebase(r: Repo, args: readonly string[]): GitResult | string {
  const f = parse(args, '--abort --no-fork-point -q --quiet')
  const saved = 'rebase-merge/orig-head'
  if (f.has('--abort')) {
    const orig = readState(r, saved)?.trim()
    if (orig === undefined) return fatal('no rebase in progress')
    const before = r.readIndex()
    const tree = readTree(readCommit(orig).tree)
    for (const p of new Set([...before.keys(), ...tree.keys()])) r.writeWork(p, tree.get(p))
    r.writeIndex(Repo.toIndex(tree))
    const name = readState(r, 'rebase-merge/head-name')?.trim() ?? ''
    r.moveHead(orig)
    if (name !== 'detached HEAD') r.attach(name)
    fs.rmSync(state(r, 'rebase-merge'), { recursive: true })
    return ''
  }
  const onto = r.rev(`${f.rest[0] ?? ''}^{commit}`) ?? fatal(`invalid upstream '${f.rest[0] ?? ''}'`)
  const head = r.head() ?? fatal('假 git 不支持在没有提交的分支上变基')
  const staged = r.indexTree(r.readIndex())
  if (compare(r.headTree(), staged).length > 0 || [...staged].some(([p, x]) => !same(r.workFile(p), x))) throw new GitError(1, 'error: cannot rebase: You have unstaged changes.\nerror: Please commit or stash them.\n')
  const branchName = r.branch()
  const on = branchName === undefined ? 'HEAD' : `Current branch ${branchName}`
  const picks = walk([head], [onto]).filter((c) => c.parents.length < 2).reverse()
  if (isAncestor(onto, head) && walk([head], [onto]).length === picks.length) return f.has('-q', '--quiet') ? '' : `${on} is up to date.\n`
  checkoutTree(r, r.headTree(), readTree(readCommit(onto).tree), 'checkout')
  r.detach(onto)
  let tip = onto
  for (const x of picks) {
    const parent = x.parents[0]
    const [base, ours, theirs] = [parent ? readTree(readCommit(parent).tree) : new Map() as Tree, readTree(readCommit(tip).tree), readTree(x.tree)]
    const label = `${x.oid.slice(0, 7)} (${subject(x.message)})`
    const m = mergeTrees(base, ours, theirs, { ours: 'HEAD', theirs: label })
    for (const [p, file] of m.work) r.writeWork(p, file)
    r.writeIndex(m.index)
    if (m.conflicts.length > 0) {
      fs.mkdirSync(state(r, 'rebase-merge'))
      fs.writeFileSync(state(r, saved), `${head}\n`)
      fs.writeFileSync(state(r, 'rebase-merge/head-name'), `${branchName === undefined ? 'detached HEAD' : `refs/heads/${branchName}`}\n`)
      throw new GitError(1, `error: could not apply ${x.oid.slice(0, 7)}... ${subject(x.message)}\n`, m.log)
    }
    const tree = writeTree(r.indexTree(m.index))
    if (tree === readCommit(tip).tree && compare(base, theirs).length > 0) continue
    tip = writeCommit({ tree, parents: [tip], author: x.author, committer: identity(r, 'COMMITTER'), message: x.message })
    r.moveHead(tip)
  }
  if (branchName !== undefined) {
    r.attach(`refs/heads/${branchName}`)
    r.moveHead(tip)
  }
  return { code: 0, stdout: '', stderr: f.has('-q', '--quiet') ? '' : `Successfully rebased and updated ${branchName === undefined ? 'detached HEAD' : `refs/heads/${branchName}`}.\n` }
}
const DIVERGED = 'hint: Diverging branches can\'t be fast-forwarded, you need to either:\nhint:\nhint: \tgit merge --no-ff\nhint:\nhint: or:\nhint:\nhint: \tgit rebase\nhint:\nhint: Disable this message with "git config set advice.diverging false"\n'

function stage(r: Repo, index: Map<string, IndexEntry[]>, match: (p: string) => boolean, opts: { untracked: boolean; force?: boolean }): void {
  for (const p of [...index.keys()].filter(match)) {
    const w = r.workFile(p)
    if (w) index.set(p, [w])
    else index.delete(p)
  }
  if (!opts.untracked) return
  for (const u of r.untracked(new Set(index.keys()))) {
    if (!match(u.path.replace(/\/$/, '')) || (u.ignored && !opts.force)) continue
    if (u.path.endsWith('/')) throw new Error(`假 git 不支持添加嵌套仓库 ${u.path}`)
    index.set(u.path, [r.workFile(u.path) as TreeFile])
  }
}

function add(r: Repo, args: readonly string[], literal: boolean): string {
  const f = parse(args, '-A --all -f -q -u')
  const specs = [...f.rest, ...(f.paths ?? [])]
  if (specs.length === 0 && !f.has('-A', '--all', '-u')) return ''
  const index = r.readIndex()
  const match = pathMatcher(r, specs, literal)
  const loose = r.untracked(new Set(index.keys()))
  const ignored: string[] = []
  for (const s of specs) {
    const rel = r.toRel(s)
    if (rel === '') continue
    const under = (p: string): boolean => p === rel || p.startsWith(`${rel}/`)
    if (![...index.keys()].some(under) && !loose.some((u) => under(u.path)) && !fs.existsSync(r.abs(rel))) return fatal(`pathspec '${s}' did not match any files`)
    if (!f.has('-f') && ![...index.keys()].some(under) && r.isIgnored(rel)) ignored.push(rel)
  }
  stage(r, index, match, { untracked: !f.has('-u'), force: f.has('-f') })
  r.writeIndex(index)
  if (ignored.length > 0) throw new GitError(1, `The following paths are ignored by one of your .gitignore files:\n${ignored.join('\n')}\nhint: Use -f if you really want to add them.\nhint: Disable this message with "git config set advice.addIgnoredFile false"\n`)
  return ''
}

function commit(r: Repo, args: readonly string[], literal: boolean): string {
  const f = parse(args, '-m= -q --quiet -a --allow-empty --amend --no-edit')
  const head = r.head()
  const merging = readState(r, 'MERGE_HEAD')?.trim()
  const index = r.readIndex()
  const specs = [...f.rest, ...(f.paths ?? [])]
  r.assertUnlocked()
  let tree: Tree
  if (specs.length > 0) {
    // 只提交指定路径：在 HEAD 上套用这些路径的工作区内容，其余暂存内容保留在暂存区
    if (merging) return fatal('cannot do a partial commit during a merge.')
    for (const s of specs) {
      const m = pathMatcher(r, [s], literal)
      if (![...index.keys(), ...r.headTree().keys()].some(m)) throw new GitError(1, `error: pathspec '${s}' did not match any file(s) known to git\n`)
    }
    const match = pathMatcher(r, specs, literal)
    stage(r, index, match, { untracked: false })
    tree = new Map([...r.headTree()].filter(([p]) => !match(p)))
    for (const [p, x] of r.indexTree(index)) if (match(p)) tree.set(p, x)
  } else {
    if (f.has('-a')) stage(r, index, () => true, { untracked: false })
    if ([...index.values()].some((e) => e[0]?.stage)) throw new GitError(128, 'error: Committing is not possible because you have unmerged files.\nhint: Fix them up in the work tree, and then use \'git add/rm <file>\'\nhint: as appropriate to mark resolution and make a commit.\nfatal: Exiting because of an unresolved conflict.\n', [...index].filter(([, e]) => e[0]?.stage).map(([p]) => `U\t${p}\n`).join(''))
    tree = r.indexTree(index)
  }
  const old = f.has('--amend') ? readCommit(head ?? fatal('You have nothing to amend.')) : undefined
  const oid = writeTree(tree)
  const parentTree = old ? (old.parents[0] ? readCommit(old.parents[0]).tree : EMPTY_TREE) : head ? readCommit(head).tree : EMPTY_TREE
  const author = old?.author ?? identity(r, 'AUTHOR')
  const committer = identity(r, 'COMMITTER')
  if (oid === parentTree && !f.has('--allow-empty') && !merging && !old) {
    const others = status(r, ['status', '--porcelain'], true)
    const why = others === '' ? 'nothing to commit, working tree clean' : others.split('\n').every((l) => l === '' || l.startsWith('??')) ? 'nothing added to commit but untracked files present (use "git add" to track)' : 'no changes added to commit (use "git add" and/or "git commit -a")'
    throw new GitError(1, '', `On branch ${r.branch() ?? 'HEAD'}\n${why}\n`)
  }
  assertNoHook(r, ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'])
  const message = f.get('-m') ?? (merging ? readState(r, 'MERGE_MSG') : old?.message)
  if (message === undefined) throw new Error('假 git 的 commit 需要 -m')
  if (message.trim() === '') throw new GitError(1, 'Aborting commit due to empty commit message.\n')
  const done = writeCommit({ tree: oid, parents: old ? old.parents : [...(head ? [head] : []), ...(merging ? [merging] : [])], author, committer, message: cleanMessage(message) })
  r.writeIndex(index)
  r.moveHead(done)
  clearMerge(r)
  if (f.has('-q', '--quiet')) return ''
  const deltas = withRenames(compare(readTree(parentTree), tree))
  const sum = deltas.length === 0 ? '' : summary(deltas, quoteOf(r), 'shortstat')
  const where = r.branch() ?? 'detached HEAD'
  return `[${where}${head ? '' : ' (root-commit)'} ${done.slice(0, 7)}] ${subject(message)}\n${sum}`
}

const checkName = (r: Repo, name: string): string => (/^[-.]|\.\.|[ ~^:?*[\\]|\/$|\.lock$|@\{|\/\/|\/\./.test(name) ? fatal(`'${name}' is not a valid branch name`) : r.ref(`refs/heads/${name}`) ? fatal(`a branch named '${name}' already exists`) : `refs/heads/${name}`)
const goneFrom = (r: Repo): string | undefined => r.head()

function switchTo(r: Repo, args: readonly string[]): GitResult | string {
  const isSwitch = args[0] === 'switch'
  const f = parse(args, `-q --quiet --detach --discard-changes --no-overwrite-ignore ${isSwitch ? '-c= -C=' : '-b= -B= -f'}`)
  const quiet = f.has('-q', '--quiet')
  if (!isSwitch && f.paths && f.paths.length >= 0 && !f.has('--detach')) {
    // checkout [<提交>] -- <路径>
    const match = pathMatcher(r, f.paths, true)
    const index = r.readIndex()
    const src = f.rest[0] ? readTree(readCommit(r.commit(f.rest[0])).tree) : r.indexTree(index)
    for (const p of f.paths) if (![...src.keys()].some(pathMatcher(r, [p], true))) throw new GitError(1, `error: pathspec '${p}' did not match any file(s) known to git\n`)
    for (const [p, x] of src) {
      if (!match(p)) continue
      if (!same(r.workFile(p), x)) r.writeWork(p, x)
      index.set(p, [x])
    }
    r.writeIndex(index)
    return ''
  }
  const created = f.get('-c', '-b')
  if (f.get('-C', '-B') !== undefined || f.has('-f', '--discard-changes')) return unsupported(args)
  if (readState(r, 'MERGE_HEAD') !== undefined && isSwitch) return fatal('cannot switch branch while merging\nConsider "git merge --quit" or "git worktree add".')
  const newRef = created === undefined ? undefined : checkName(r, created)
  const target = f.rest[0] ?? 'HEAD'
  const ref = `refs/heads/${target}`
  const named = r.ref(ref) !== undefined && !f.has('--detach') && !newRef
  const before = goneFrom(r)
  if (newRef && !before && f.rest.length === 0) {
    r.attach(newRef)
    return ''
  }
  const oid = named ? (r.ref(ref) as string) : r.rev(`${target}^{commit}`)
  if (!oid) return isSwitch ? fatal(`invalid reference: ${target}`) : (() => { throw new GitError(1, `error: pathspec '${target}' did not match any file(s) known to git\n`) })()
  if (!named && !newRef && !f.has('--detach') && (isSwitch || created === undefined)) {
    if (isSwitch) return fatal(`a branch is expected, got commit '${target}'`)
  }
  if (named) {
    const at = r.checkedOutAt(ref)
    if (at && at !== r.root) return fatal(`'${target}' is already used by worktree at '${at}'`)
  }
  checkoutTree(r, r.headTree(), readTree(readCommit(oid).tree), 'checkout')
  assertNoHook(r, ['post-checkout'])
  if (newRef) {
    r.setRef(newRef, oid)
    r.attach(newRef)
  } else if (named) r.attach(ref)
  else r.detach(oid)
  return { code: 0, stdout: '', stderr: quiet ? '' : newRef ? `Switched to a new branch '${created}'\n` : named ? `Switched to branch '${target}'\n` : `HEAD is now at ${oid.slice(0, 7)} ${subject(readCommit(oid).message)}\n` }
}

function branch(r: Repo, args: readonly string[]): string {
  const f = parse(args, '--show-current --list --no-track -D -d -f -m -M -q --contains= --format=')
  if (f.has('--show-current')) return r.branch() ? `${r.branch()}\n` : ''
  const names = [...f.rest, ...(f.paths ?? [])]
  if (f.has('-D', '-d')) {
    let out = ''
    for (const n of names) {
      const oid = r.ref(`refs/heads/${n}`)
      if (!oid) throw new GitError(1, `error: branch '${n}' not found\n`, out)
      const at = r.checkedOutAt(`refs/heads/${n}`)
      if (at) throw new GitError(1, `error: cannot delete branch '${n}' used by worktree at '${at}'\n`, out)
      if (f.has('-d') && !isAncestor(oid, r.head() as string)) throw new GitError(1, `error: the branch '${n}' is not fully merged\n`, out)
      r.deleteRef(`refs/heads/${n}`)
      if (!f.has('-q')) out += `Deleted branch ${n} (was ${oid.slice(0, 7)}).\n`
    }
    return out
  }
  if (f.has('-m', '-M')) {
    const [from, to] = names.length === 2 ? names : [r.branch(), names[0]]
    const oid = r.ref(`refs/heads/${from}`)
    const target = f.has('-M') ? `refs/heads/${to}` : checkName(r, to as string)
    const holders = r.worktrees().filter((w) => r.headOf(w.gitDir).branch === `refs/heads/${from}`)
    if (oid) {
      r.deleteRef(`refs/heads/${from}`)
      r.setRef(target, oid)
    }
    for (const w of holders) fs.writeFileSync(join(w.gitDir, 'HEAD'), `ref: ${target}\n`)
    return ''
  }
  if (f.has('--list') || names.length === 0) {
    if (f.get('--contains', '--format') !== undefined) return unsupported(args)
    const res = names.map((n) => new RegExp(`^${n.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`))
    const cur = r.headRef()
    const lines = r.refs('refs/heads/').filter((x) => res.length === 0 || res.some((re) => re.test(x.slice(11)))).map((x) => `${x === cur ? '*' : r.checkedOutAt(x) ? '+' : ' '} ${x.slice(11)}\n`)
    if (!cur && res.length === 0) lines.unshift(`* (HEAD detached at ${(r.head() ?? '').slice(0, 7)})\n`)
    return lines.join('')
  }
  const [name, start = 'HEAD'] = names as [string, string?]
  const ref = `refs/heads/${name}`
  const oid = r.rev(`${start}^{commit}`) ?? fatal(`not a valid object name: '${start}'`)
  if (f.has('-f') && r.ref(ref)) {
    const at = r.checkedOutAt(ref)
    if (at) return fatal(`cannot force update the branch '${name}' used by worktree at '${at}'`)
  } else checkName(r, name)
  r.setRef(ref, oid)
  return ''
}

function worktree(r: Repo, args: readonly string[]): GitResult | string {
  const sub = args[1]
  const f = parse(args.slice(1), '--porcelain -b= --detach --force -f -q -v --no-checkout')
  if (sub === 'list') {
    if (!f.has('--porcelain')) return unsupported(args)
    return r
      .worktrees()
      .map((w) => {
        const h = r.headOf(w.gitDir)
        const gone = !fs.existsSync(join(w.path, '.git')) ? 'prunable gitdir file points to non-existent location\n' : ''
        return `worktree ${w.path}\nHEAD ${h.oid ?? '0'.repeat(40)}\n${h.branch ? `branch ${h.branch}\n` : 'detached\n'}${gone}\n`
      })
      .join('')
  }
  if (sub === 'prune') {
    for (const w of r.worktrees().slice(1)) if (!fs.existsSync(join(w.path, '.git'))) fs.rmSync(w.gitDir, { recursive: true })
    return ''
  }
  const dir = resolve(r.cwd, f.rest[0] ?? fatal('usage: git worktree'))
  const real = (p: string): string => {
    for (let d = p, tail = ''; ; tail = join(basename(d), tail), d = resolve(d, '..')) if (fs.existsSync(d)) return join(fs.realpathSync(d), tail)
  }
  const path = real(dir).replace(/\/$/, '')
  const known = r.worktrees().find((w) => w.path === path)
  if (sub === 'remove') {
    if (!known) return fatal(`'${f.rest[0]}' is not a working tree`)
    if (known.gitDir === r.commonDir) return fatal(`'${f.rest[0]}' is a main working tree`)
    if (fs.existsSync(path)) {
      if (!fs.existsSync(join(path, '.git'))) return fatal(`validation failed, cannot remove working tree: '${path}/.git' does not exist`)
      const w = Repo.at(path, r.env)
      if (!f.has('--force', '-f') && status(w, ['status', '--porcelain'], true) !== '') return fatal(`'${f.rest[0]}' contains modified or untracked files, use --force to delete it`)
      fs.rmSync(path, { recursive: true })
    }
    fs.rmSync(known.gitDir, { recursive: true })
    return ''
  }
  if (sub === 'move') {
    if (!known) return fatal(`'${f.rest[0]}' is not a working tree`)
    const to = real(resolve(r.cwd, f.rest[1] as string))
    if (fs.existsSync(to)) return fatal(`target '${f.rest[1]}' already exists`)
    fs.renameSync(path, to)
    fs.writeFileSync(join(known.gitDir, 'gitdir'), `${to}/.git\n`)
    return ''
  }
  if (sub === 'repair') {
    // 只支持给出路径：目录里的 .git 指向的登记记着别的位置时改过来
    const admin = /^gitdir: (.+)$/m.exec(fs.readFileSync(join(path, '.git'), 'utf8'))?.[1] ?? unsupported(args)
    const file = join(admin as string, 'gitdir')
    if (fs.readFileSync(file, 'utf8').trim() === `${path}/.git`) return ''
    fs.writeFileSync(file, `${path}/.git\n`)
    return { code: 0, stdout: '', stderr: `repair: gitdir incorrect: ${file}\n` }
  }
  if (sub !== 'add') return unsupported(args)
  if (known && !fs.existsSync(path)) return fatal(`'${f.rest[0]}' is a missing but already registered worktree;\nuse 'add -f' to override, or 'prune' or 'remove' to clear`)
  if (fs.existsSync(path) && (!fs.statSync(path).isDirectory() || fs.readdirSync(path).length > 0)) return fatal(`'${f.rest[0]}' already exists`)
  const made = f.get('-b')
  let ref: string | undefined
  let start = f.rest[1] ?? 'HEAD'
  let auto = false
  if (made !== undefined) {
    // 名字被占用时真 git 的退出码是 255
    if (r.ref(`refs/heads/${made}`)) return fatal(`a branch named '${made}' already exists`, 255)
    ref = checkName(r, made)
  }
  else if (!f.has('--detach')) {
    if (f.rest[1] === undefined) start = basename(path)
    if (r.ref(`refs/heads/${start}`)) ref = `refs/heads/${start}`
    else if (f.rest[1] === undefined) {
      ref = checkName(r, start)
      start = 'HEAD'
      auto = true
    }
    const at = ref && r.checkedOutAt(ref)
    if (at) return fatal(`'${start}' is already used by worktree at '${at}'`)
  }
  const oid = r.rev(`${start}^{commit}`) ?? fatal(`invalid reference: ${start}`)
  const isNew = made !== undefined || auto
  if (isNew) r.setRef(ref as string, oid)
  let id = basename(path)
  for (let n = 1; fs.existsSync(join(r.commonDir, 'worktrees', id)); n++) id = `${basename(path)}${n}`
  const admin = join(r.commonDir, 'worktrees', id)
  fs.mkdirSync(admin, { recursive: true })
  fs.mkdirSync(path, { recursive: true })
  fs.writeFileSync(join(admin, 'commondir'), '../..\n')
  fs.writeFileSync(join(admin, 'gitdir'), `${path}/.git\n`)
  fs.writeFileSync(join(admin, 'HEAD'), ref ? `ref: ${ref}\n` : `${oid}\n`)
  fs.writeFileSync(join(path, '.git'), `gitdir: ${admin}\n`)
  const w = Repo.at(path, r.env)
  const tree = readTree(readCommit(oid).tree)
  if (!f.has('--no-checkout')) {
    for (const [p, x] of tree) w.writeWork(p, x)
    w.writeIndex(Repo.toIndex(tree))
  }
  const what = ref ? (isNew ? `new branch '${ref.slice(11)}'` : `checking out '${start}'`) : `detached HEAD ${oid.slice(0, 7)}`
  return { code: 0, stdout: f.has('-q', '--no-checkout') ? '' : `HEAD is now at ${oid.slice(0, 7)} ${subject(readCommit(oid).message)}\n`, stderr: f.has('-q') ? '' : `Preparing worktree (${what})\n` }
}

/** 提交范围参数 → 起点与排除 */
function range(r: Repo, specs: readonly string[]): { starts: string[]; excludes: string[] } {
  const starts: string[] = []
  const excludes: string[] = []
  for (const s of specs) {
    const three = s.split('...')
    const two = s.split('..')
    if (three.length === 2) throw new Error('假 git 只在 rev-list --left-right 与 diff 里支持 A...B')
    if (two.length === 2) {
      excludes.push(r.commit(two[0] || 'HEAD'))
      starts.push(r.commit(two[1] || 'HEAD'))
    } else if (s.startsWith('^')) excludes.push(r.commit(s.slice(1)))
    else starts.push(r.commit(s))
  }
  if (starts.length === 0) starts.push(r.head() ?? fatal(`your current branch '${r.branch()}' does not have any commits yet`))
  return { starts, excludes }
}

function pretty(c: Commit, format: string): string {
  const iso = (who: string): string => {
    const m = / (\d+) ([+-])(\d\d)(\d\d)$/.exec(who) as RegExpExecArray
    const shift = (Number(m[3]) * 60 + Number(m[4])) * (m[2] === '-' ? -1 : 1)
    const zone = shift === 0 ? 'Z' : `${m[2]}${m[3]}:${m[4]}`
    return new Date((Number(m[1]) + shift * 60) * 1000).toISOString().slice(0, 19) + zone
  }
  const body = c.message.replace(/^\n+/, '')
  return format.replace(/%(x[0-9a-fA-F]{2}|c[tIne]|a[tIne]|.)/g, (all, k: string) => {
    if (k.startsWith('x')) return String.fromCharCode(parseInt(k.slice(1), 16))
    const who = k.startsWith('c') ? c.committer : c.author
    switch (k) {
      case 'H': return c.oid
      case 'h': return c.oid.slice(0, 7)
      case 'T': return c.tree
      case 'P': return c.parents.join(' ')
      case 'p': return c.parents.map((p) => p.slice(0, 7)).join(' ')
      case 's': return subject(c.message)
      case 'B': return body
      case 'b': return body.includes('\n\n') ? body.slice(body.indexOf('\n\n') + 2) : ''
      case 'n': return '\n'
      case '%': return '%'
      case 'ct': case 'at': return String(/ (\d+) [+-]\d+$/.exec(who)?.[1])
      case 'cI': case 'aI': return iso(who)
      case 'cn': case 'an': return who.replace(/ <.*$/, '')
      case 'ce': case 'ae': return /<(.*)>/.exec(who)?.[1] ?? ''
      default: throw new Error(`假 git 不支持格式 ${all}`)
    }
  })
}

const treeOf = (oid: string | undefined): Tree => (oid ? readTree(readCommit(oid).tree) : new Map<string, TreeFile>())
function log(r: Repo, args: readonly string[], literal: boolean): string {
  const f = parse(args, `--oneline --merges --no-merges --max-count= -n= --format= --grep= -F ${DIFF_FLAGS}`)
  // 不带 -- 时，解析不了的参数当成路径
  const specs = f.paths ? f.rest : f.rest.filter((s) => s.includes('..') || r.rev(s) !== undefined)
  const loose = f.rest.filter((s) => !specs.includes(s))
  for (const s of loose) if (!fs.existsSync(resolve(r.cwd, s))) r.commit(s)
  const { starts, excludes } = range(r, specs)
  const paths = [...loose, ...(f.paths ?? [])]
  let list = walk(starts, excludes)
  if (f.has('--merges')) list = list.filter((c) => c.parents.length > 1)
  if (f.has('--no-merges')) list = list.filter((c) => c.parents.length < 2)
  const grep = f.get('--grep')
  if (grep !== undefined) {
    if (!f.has('-F')) return unsupported(args)
    list = list.filter((c) => c.message.includes(grep))
  }
  const match = pathMatcher(r, paths, literal)
  if (paths.length > 0) list = list.filter((c) => (c.parents.length === 0 ? [undefined] : c.parents).every((p) => compare(treeOf(p), treeOf(c.oid)).some((d) => match(d.path))))
  const max = f.get('--max-count', '-n')
  if (max !== undefined) list = list.slice(0, Number(max))
  const format = f.has('--oneline') ? '%h %s' : f.get('--format')
  if (format === undefined) return unsupported(args)
  const fmt = formatOf(f, quoteOf(r), 'none')
  return list
    .map((c) => {
      const head = format === '' ? '' : `${pretty(c, format)}\n`
      if (fmt.mode === 'none' || c.parents.length > 1) return head
      let d = compare(treeOf(c.parents[0]), treeOf(c.oid)).filter((x) => match(x.path))
      if (!f.has('--no-renames')) d = withRenames(d)
      return `${head}${format === '' || f.has('--oneline') ? '' : '\n'}${render(d, fmt)}`
    })
    .join(format === '' && fmt.mode !== 'none' ? '\n' : '')
}

function show(r: Repo, args: readonly string[]): string | Buffer {
  const f = parse(args, `--format= ${DIFF_FLAGS}`)
  const spec = f.rest[0] ?? 'HEAD'
  if (f.rest.length > 1 || f.paths?.length) return unsupported(args)
  if (spec.includes(':')) {
    const oid = r.rev(spec)
    const [rev = '', path = ''] = [spec.slice(0, spec.indexOf(':')), spec.slice(spec.indexOf(':') + 1)]
    if (!oid) return r.rev(rev || 'HEAD') ? fatal(`path '${path}' does not exist in '${rev}'`) : fatal(`invalid object name '${rev}'.`)
    const o = getObject(oid) as { type: string; data: Buffer }
    return o.type === 'blob' ? o.data : `tree ${spec}\n\n${readDir(oid).map((e) => `${e.name}${e.type === 'tree' ? '/' : ''}\n`).join('')}`
  }
  const c = readCommit(r.commit(spec))
  const format = f.get('--format')
  if (format === undefined) return unsupported(args)
  const fmt = formatOf(f, quoteOf(r))
  const head = format === '' ? '' : `${pretty(c, format)}\n`
  if (c.parents.length > 1) return fmt.mode === 'patch' ? unsupported(args) : head
  let d = compare(treeOf(c.parents[0]), treeOf(c.oid))
  if (!f.has('--no-renames')) d = withRenames(d)
  return `${head}${head ? '\n' : ''}${render(d, fmt)}`
}

function diff(r: Repo, args: readonly string[], literal: boolean): GitResult | string {
  const f = parse(args, `--cached --staged --quiet --exit-code --diff-filter= ${DIFF_FLAGS}`)
  const quote = quoteOf(r)
  const specs = f.paths ? f.rest : f.rest.filter((s) => s.includes('..') || r.rev(s) !== undefined)
  const paths = [...f.rest.filter((s) => !specs.includes(s)), ...(f.paths ?? [])]
  const match = pathMatcher(r, paths, literal)
  const index = r.readIndex()
  const unmerged = [...index].filter(([p, e]) => e[0]?.stage && match(p)).map(([p]) => p)
  const fmt = formatOf(f, quote)
  if (f.get('--diff-filter') === 'U') return unmerged.map((p) => (fmt.z ? p : quote(p)) + (fmt.z ? '\0' : '\n')).join('')
  const deletedOnly = f.get('--diff-filter') === 'D'
  if (f.get('--diff-filter') !== undefined && (!deletedOnly || unmerged.length > 0)) return unsupported(args)
  const work = (): Tree => new Map([...index.keys()].flatMap((p) => { const w = r.workFile(p); return w ? [[p, w] as [string, TreeFile]] : [] }))
  let a: Tree
  let b: Tree
  const one = specs[0]
  const treeAt = (s: string): Tree => readTree(r.rev(`${s}^{tree}`) ?? fatal(`ambiguous argument '${s}': unknown revision or path not in the working tree.`))
  if (one?.includes('...')) {
    const [x = '', y = ''] = one.split('...')
    ;[a, b] = [treeOf(mergeBase(r.commit(x || 'HEAD'), r.commit(y || 'HEAD'))), treeAt(y || 'HEAD')]
  } else if (one?.includes('..')) [a, b] = one.split('..').map((s) => treeAt(s || 'HEAD')) as [Tree, Tree]
  else if (specs.length === 2) [a, b] = specs.map(treeAt) as [Tree, Tree]
  else if (f.has('--cached', '--staged')) [a, b] = [one ? treeAt(one) : r.headTree(), r.indexTree(index)]
  else if (one) [a, b] = [treeAt(one), work()]
  else [a, b] = [r.indexTree(index), work()]
  if (specs.length < 2 && !one?.includes('..') && unmerged.length > 0) {
    if (fmt.mode !== 'name-only') throw new Error('假 git 在有冲突时的 diff 只支持 --name-only')
    unmerged.forEach((p) => void (a.delete(p), b.delete(p)))
  }
  let list = compare(a, b).filter((d) => match(d.path))
  if (!f.has('--no-renames')) list = withRenames(list)
  if (deletedOnly) list = list.filter((d) => !d.b)
  if (f.has('--binary') && fmt.mode === 'patch' && list.some((d) => [d.a, d.b].some((x) => x && isBinary(blobOf(x.oid))))) throw new Error('假 git 不支持二进制补丁')
  if (f.has('--quiet')) return { code: list.length > 0 || unmerged.length > 0 ? 1 : 0, stdout: '', stderr: '' }
  let out = render(list, fmt)
  if (specs.length < 2 && !one?.includes('..') && unmerged.length > 0) out = sortedPaths([...list.map((d) => d.path), ...unmerged]).map((p) => (fmt.z ? p : quote(p)) + (fmt.z ? '\0' : '\n')).join('')
  return f.has('--exit-code') && list.length > 0 ? { code: 1, stdout: out, stderr: '' } : out
}

/** 上级目录所在的仓库把这个目录记成 submodule（索引里 160000 的条目）时，输出那个仓库的根 */
function superprojectOf(r: Repo): string {
  let outer: Repo
  try {
    outer = Repo.at(dirname(r.root), r.env)
  } catch {
    return ''
  }
  return outer.readIndex().get(relative(outer.root, r.root))?.[0]?.mode === '160000' ? `${outer.root}\n` : ''
}

/** 远端仓库：只支持本机路径 */
function remoteRepo(r: Repo, name: string): Repo {
  const url = r.config().get(`remote.${name}.url`) ?? name
  try {
    return Repo.at(resolve(r.root, url), r.env)
  } catch {
    return fatal(`'${url}' does not appear to be a git repository`)
  }
}

function remote(r: Repo, args: readonly string[]): string {
  const f = parse(args, '')
  const names = [...r.config().keys()].flatMap((k) => /^remote\.(.+)\.url$/.exec(k)?.[1] ?? [])
  if (f.rest.length === 0) return names.sort().map((n) => `${n}\n`).join('')
  const [verb, name = '', url = ''] = f.rest
  if (verb !== 'add' || f.rest.length !== 3) return unsupported(args)
  if (names.includes(name)) throw new GitError(3, `error: remote ${name} already exists.\n`)
  r.setConfig(`remote.${name}.url`, url)
  r.setConfig(`remote.${name}.fetch`, `+refs/heads/*:refs/remotes/${name}/*`)
  return ''
}

function lsRemote(r: Repo, args: readonly string[]): string {
  const f = parse(args, '--symref')
  const [name = '', ...patterns] = f.rest
  const from = remoteRepo(r, name)
  const linkOf = (ref: string): string | undefined => (ref === 'HEAD' ? from.headRef() : /^ref: (.*)$/m.exec(fs.readFileSync(join(from.commonDir, ref), 'utf8'))?.[1])
  return ['HEAD', ...from.refs()]
    .filter((x) => from.ref(x) !== undefined && (patterns.length === 0 || patterns.some((p) => x === p || x.endsWith(`/${p}`))))
    .map((x) => `${f.has('--symref') && linkOf(x) !== undefined ? `ref: ${linkOf(x)}\t${x}\n` : ''}${from.ref(x)}\t${x}\n`)
    .join('')
}

/** 对象库是全局的，拉取只要复制引用 */
function fetchRefs(r: Repo, args: readonly string[]): string {
  const f = parse(args, '--quiet --no-tags --no-recurse-submodules --no-write-fetch-head')
  const [name = '', ...specs] = f.rest
  const from = remoteRepo(r, name)
  if (!f.has('--quiet') || specs.length === 0) return unsupported(args)
  const pairs = specs.flatMap((s): string[][] => {
    const all = /^\+(refs\/(?:heads|tags)\/)\*:(refs\/[^:*]+\/)\*$/.exec(s)
    if (all) return from.refs(all[1]).map((x) => [s, x, `${all[2]}${x.slice((all[1] as string).length)}`])
    return [/^\+(HEAD|refs\/heads\/[^:*]+):(refs\/[^:*]+)$/.exec(s) ?? unsupported(args)]
  })
  const tip = (src: string): string | undefined => (src === 'HEAD' ? from.head() : from.ref(src))
  for (const [, src = ''] of pairs) if (tip(src) === undefined) return fatal(`couldn't find remote ref ${src}`)
  for (const [, src = '', dst = ''] of pairs) r.setRef(dst, tip(src) as string)
  if (f.has('--no-write-fetch-head')) return ''
  fs.writeFileSync(join(r.gitDir, 'FETCH_HEAD'), pairs.map(([, src = '']) => `${from.ref(src)}\t\t${src}\n`).join(''))
  return ''
}

/** 推送：对象库是全局的，只移动远端引用；不支持强制，远端不是祖先就拒绝 */
function push(r: Repo, args: readonly string[]): GitResult {
  const f = parse(args, '--no-follow-tags --no-recurse-submodules')
  const [name = '', spec = ''] = f.rest
  const [, src = '', branch = ''] = /^([0-9a-f]{40}):refs\/heads\/([^:*]+)$/.exec(spec) ?? unsupported(args)
  const to = remoteRepo(r, name)
  const url = r.config().get(`remote.${name}.url`) ?? name
  const old = to.ref(`refs/heads/${branch}`)
  if (old === src) return { code: 0, stdout: '', stderr: 'Everything up-to-date\n' }
  if (old !== undefined && !isAncestor(old, src)) {
    const known = r.refs().some((x) => isAncestor(old, r.ref(x) as string))
    return { code: 1, stdout: '', stderr: `To ${url}\n ! [rejected]        ${src} -> ${branch} (${known ? 'non-fast-forward' : 'fetch first'})\nerror: failed to push some refs to '${url}'\n` }
  }
  to.setRef(`refs/heads/${branch}`, src)
  if (r.config().get(`remote.${name}.fetch`) !== undefined) r.setRef(`refs/remotes/${name}/${branch}`, src)
  return { code: 0, stdout: '', stderr: `To ${url}\n${old === undefined ? ` * [new branch]      ${src} -> ${branch}` : `   ${old.slice(0, 7)}..${src.slice(0, 7)}  ${src} -> ${branch}`}\n` }
}

function revParse(r: Repo, args: readonly string[]): string {
  const f = parse(args, '--path-format= --git-common-dir --git-dir --git-path= --show-toplevel --abbrev-ref --verify -q --quiet --short --is-inside-work-tree --symbolic-full-name --absolute-git-dir --show-superproject-working-tree')
  const absolute = f.get('--path-format') === 'absolute'
  // 相对路径的写法：在仓库根目录时是 .git，其余给出绝对路径或 ../
  const show = (p: string): string => (absolute ? p : p.startsWith(`${r.root}/.git`) ? relative(r.cwd, p) || '.' : p)
  // 按参数出现的顺序输出
  let out = ''
  for (const a of args.slice(1)) {
    if (a === '--git-common-dir') out += `${show(r.commonDir)}\n`
    // --git-dir 在子目录里给绝对路径
    else if (a === '--git-dir') out += `${r.cwd === r.root || absolute ? show(r.gitDir) : r.gitDir}\n`
    else if (a === '--absolute-git-dir') out += `${r.gitDir}\n`
    else if (a === '--show-toplevel') out += `${r.root}\n`
    else if (a === '--show-superproject-working-tree') out += superprojectOf(r)
    else if (a === '--is-inside-work-tree') out += 'true\n'
  }
  const gp = f.get('--git-path')
  if (gp !== undefined) out += `${show(join(/^(refs|objects|hooks|info|config|packed-refs)/.test(gp) ? r.commonDir : r.gitDir, gp))}\n`
  const quiet = f.has('-q', '--quiet')
  for (const s of f.rest) {
    if (f.has('--abbrev-ref', '--symbolic-full-name')) {
      const up = /^(.*)@\{(?:u|upstream)\}$/.exec(s)
      const full = up ? r.upstream(up[1] || r.branch()) : s === 'HEAD' ? (r.headRef() ?? 'HEAD') : r.fullRef(s)
      if (up && !full) return fatal(`no upstream configured for branch '${up[1] || r.branch()}'`)
      if (full === undefined || r.rev(up ? full : s) === undefined) return fatal(`ambiguous argument '${s}': unknown revision or path not in the working tree.`)
      out += `${f.has('--abbrev-ref') ? full.replace(/^refs\/(heads|remotes|tags)\//, '') : full}\n`
      continue
    }
    const oid = r.rev(s)
    if (oid === undefined) {
      if (quiet) throw new GitError(1, '')
      if (f.has('--verify')) return fatal('Needed a single revision')
      throw new GitError(128, `fatal: ambiguous argument '${s}': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'\n`, `${out}${s}\n`)
    }
    out += `${f.has('--short') ? oid.slice(0, 7) : oid}\n`
  }
  return out
}

function lsFiles(r: Repo, args: readonly string[], literal: boolean): string {
  const f = parse(args, '--others --exclude-standard -z --cached --error-unmatch -o -c -s --stage')
  const specs = [...f.rest, ...(f.paths ?? [])]
  const match = pathMatcher(r, specs, literal)
  const index = r.readIndex()
  if (f.has('-s', '--stage')) return unsupported(args)
  const here = relative(r.root, r.cwd)
  const inside = (p: string): boolean => here === '' || p.startsWith(`${here}/`)
  const others = f.has('--others', '-o')
  let list: string[] = []
  if (!others || f.has('--cached', '-c')) list = sortedPaths(index.keys()).flatMap((p) => (index.get(p) as IndexEntry[]).map(() => p))
  if (others) {
    if (!f.has('--exclude-standard')) return unsupported(args)
    list = [...r.untracked(new Set(index.keys())).filter((u) => !u.ignored).map((u) => u.path), ...list]
  }
  list = list.filter((p) => inside(p) && match(p.replace(/\/$/, '')))
  if (f.has('--error-unmatch')) {
    const miss = specs.find((s) => !list.some(pathMatcher(r, [s], literal)))
    if (miss !== undefined) throw new GitError(1, `error: pathspec '${miss}' did not match any file(s) known to git\nDid you forget to 'git add'?\n`)
  }
  const quote = quoteOf(r)
  return list.map((p) => (here === '' ? p : p.slice(here.length + 1))).map((p) => (f.has('-z') ? `${p}\0` : `${quote(p)}\n`)).join('')
}

function lsTree(r: Repo, args: readonly string[]): string {
  const f = parse(args, '-r --name-only -z -l --full-tree')
  if (f.rest.length !== 1 || f.paths?.length) return unsupported(args)
  const root = r.rev(`${f.rest[0]}^{tree}`) ?? (r.rev(f.rest[0] as string) && getObject(r.rev(f.rest[0] as string) as string)?.type === 'tree' ? (r.rev(f.rest[0] as string) as string) : getObject(r.rev(f.rest[0] as string) ?? '') ? fatal('not a tree object') : fatal(`Not a valid object name ${f.rest[0]}`))
  const quote = quoteOf(r)
  const rows = f.has('-r') ? sortedPaths(readTree(root).keys()).map((p) => ({ ...(readTree(root).get(p) as TreeFile), name: p, type: 'blob' })) : readDir(root)
  return rows
    .map((e) => {
      const name = f.has('-z') ? e.name : quote(e.name)
      const size = f.has('-l') ? ` ${(e.type === 'blob' ? String(blobOf(e.oid).length) : '-').padStart(7)}` : ''
      return (f.has('--name-only') ? name : `${e.mode} ${e.type} ${e.oid}${size}\t${name}`) + (f.has('-z') ? '\0' : '\n')
    })
    .join('')
}

function init(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]): string {
  const f = parse(args, '-q --quiet -b= --initial-branch=')
  const root = fs.realpathSync(f.rest[0] === undefined ? cwd : (fs.mkdirSync(resolve(cwd, f.rest[0]), { recursive: true }), resolve(cwd, f.rest[0])))
  const git = join(root, '.git')
  const again = fs.existsSync(join(git, 'HEAD'))
  for (const d of ['refs/heads', 'refs/tags', 'info', 'objects', 'hooks']) fs.mkdirSync(join(git, d), { recursive: true })
  if (!again) {
    fs.writeFileSync(join(git, 'HEAD'), `ref: refs/heads/${f.get('-b', '--initial-branch') ?? 'main'}\n`)
    fs.writeFileSync(join(git, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n')
    fs.writeFileSync(join(git, 'info/exclude'), '')
  }
  return f.has('-q', '--quiet') ? '' : `${again ? 'Reinitialized existing' : 'Initialized empty'} Git repository in ${git}/\n`
}

export function runGit(argsIn: readonly string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; input?: Buffer }): GitResult {
  const env = opts.env ?? process.env
  let cwd = opts.cwd
  const args = [...argsIn]
  const overrides: [string, string][] = []
  let literal = false
  for (;;) {
    if (args[0] === '-C') cwd = resolve(cwd, args.splice(0, 2)[1] as string)
    else if (args[0] === '-c') {
      const [k = '', v = ''] = (args.splice(0, 2)[1] as string).split(/=(.*)/s)
      overrides.push([k.toLowerCase(), v])
    } else if (args[0] === '--literal-pathspecs') literal = Boolean(args.shift())
    else if (args[0] === '--no-optional-locks') args.shift()
    else break
  }
  try {
    if (args[0] === '--version') return { code: 0, stdout: 'git version 2.0.0 (fake)\n', stderr: '' }
    if (!fs.existsSync(cwd)) fatal(`cannot change to '${cwd}': No such file or directory`)
    if (args[0] === 'init') return { code: 0, stdout: init(cwd, env, args), stderr: '' }
    const r = Repo.open(cwd, env)
    if (overrides.length > 0) {
      const base = r.config.bind(r)
      r.config = () => new Map([...base(), ...overrides])
    }
    const out = dispatch(r, args, literal, opts.input)
    return typeof out === 'string' || Buffer.isBuffer(out) ? { code: 0, stdout: out, stderr: '' } : out
  } catch (e) {
    if (e instanceof GitError) return { code: e.code, stdout: e.stdout, stderr: e.message }
    throw e
  }
}

function dispatch(r: Repo, args: readonly string[], literal: boolean, input: Buffer | undefined): GitResult | string | Buffer {
  switch (args[0]) {
    case 'status': return status(r, args, literal)
    case 'add': return add(r, args, literal)
    case 'commit': return commit(r, args, literal)
    case 'merge': return merge(r, args)
    case 'rebase': return rebase(r, args)
    case 'switch': case 'checkout': return switchTo(r, args)
    case 'branch': return branch(r, args)
    case 'worktree': return worktree(r, args)
    case 'log': return log(r, args, literal)
    case 'show': return show(r, args)
    case 'diff': return diff(r, args, literal)
    case 'rev-parse': return revParse(r, args)
    case 'remote': return remote(r, args)
    case 'ls-remote': return lsRemote(r, args)
    case 'fetch': return fetchRefs(r, args)
    case 'push': return push(r, args)
    case 'ls-files': return lsFiles(r, args, literal)
    case 'ls-tree': return lsTree(r, args)
    case 'config': {
      const f = parse(args, '--unset --get --local')
      const [key = '', value] = f.rest
      if (f.has('--unset')) return r.setConfig(key, undefined) ? '' : { code: 5, stdout: '', stderr: '' }
      if (value !== undefined) return r.setConfig(key, value) ? '' : ''
      const v = r.config().get(key.toLowerCase())
      return v === undefined ? { code: 1, stdout: '', stderr: '' } : `${v}\n`
    }
    case 'rm': {
      const f = parse(args, '-r -q --cached --ignore-unmatch -f')
      const specs = [...f.rest, ...(f.paths ?? [])]
      const index = r.readIndex()
      for (const s of specs) {
        const m = pathMatcher(r, [s], literal)
        const hits = [...index.keys()].filter(m)
        if (hits.length === 0 && !f.has('--ignore-unmatch')) return fatal(`pathspec '${s}' did not match any files`)
        if (hits.some((p) => p !== r.toRel(s)) && !f.has('-r')) return fatal(`not removing '${s}' recursively without -r`)
      }
      const hits = [...index.keys()].filter(pathMatcher(r, specs, literal))
      const head = r.headTree()
      if (!f.has('-f', '--cached')) {
        const changed = hits.filter((p) => { const w = r.workFile(p); return w !== undefined && (!same(w, index.get(p)?.[0]) || !same(head.get(p), index.get(p)?.[0])) })
        if (changed.length > 0) throw new GitError(1, `error: the following file has local modifications:\n    ${changed.join('\n    ')}\n(use --cached to keep the file, or -f to force removal)\n`)
      }
      for (const p of hits) {
        index.delete(p)
        if (!f.has('--cached')) r.writeWork(p, undefined)
      }
      r.writeIndex(index)
      return f.has('-q') ? '' : hits.map((p) => `rm '${p}'\n`).join('')
    }
    case 'reset': {
      const f = parse(args, '--hard --keep --quiet -q --soft --mixed')
      if (f.paths) {
        const match = pathMatcher(r, f.paths, literal)
        const src = f.rest[0] ? treeOf(r.commit(f.rest[0])) : r.headTree()
        const index = r.readIndex()
        for (const p of [...index.keys()].filter(match)) index.delete(p)
        for (const [p, x] of src) if (match(p)) index.set(p, [x])
        r.writeIndex(index)
        return ''
      }
      const oid = r.commit(f.rest[0] ?? 'HEAD')
      const to = treeOf(oid)
      if (f.has('--keep')) {
        if (readState(r, 'MERGE_HEAD') !== undefined) return fatal('Cannot do a keep reset in the middle of a merge.')
        const from = r.headTree()
        const index = r.readIndex()
        const deltas = compare(from, to)
        const stale = deltas.find((d) => d.a && (!same(index.get(d.path)?.[0], d.a) || !same(r.workFile(d.path), d.a)))
        if (stale) throw new GitError(128, `error: Entry '${stale.path}' not uptodate. Cannot merge.\nfatal: Could not reset index file to revision '${f.rest[0] ?? 'HEAD'}'.\n`)
        for (const d of deltas) if (!d.b) r.writeWork(d.path, undefined)
        for (const d of deltas) if (d.b) r.writeWork(d.path, d.b)
        r.writeIndex(Repo.toIndex(to))
        r.moveHead(oid)
        return ''
      }
      if (f.has('--hard')) {
        const index = r.readIndex()
        for (const p of new Set([...index.keys(), ...r.headTree().keys()])) if (!to.has(p)) r.writeWork(p, undefined)
        for (const [p, x] of to) if (!same(r.workFile(p), x)) r.writeWork(p, x)
      }
      if (!f.has('--soft')) r.writeIndex(Repo.toIndex(to))
      clearMerge(r)
      r.moveHead(oid)
      return f.has('-q', '--quiet') || !f.has('--hard') ? '' : `HEAD is now at ${oid.slice(0, 7)} ${subject(readCommit(oid).message)}\n`
    }
    case 'rev-list': {
      const f = parse(args, '--count --left-right --no-merges --merges --max-count= -n= --ignore-missing')
      const pair = f.rest[0]?.split('...')
      if (f.has('--left-right')) {
        if (pair?.length !== 2 || !f.has('--count')) return unsupported(args)
        const [a, b] = pair.map((s) => r.commit(s || 'HEAD')) as [string, string]
        return `${walk([a], [b]).length}\t${walk([b], [a]).length}\n`
      }
      const known = f.has('--ignore-missing') ? f.rest.filter((s) => r.rev(s.replace(/^\^/, '')) !== undefined) : f.rest
      const { starts, excludes } = range(r, known)
      let list = walk(starts, excludes)
      if (f.has('--no-merges')) list = list.filter((c) => c.parents.length < 2)
      if (f.has('--merges')) list = list.filter((c) => c.parents.length > 1)
      const max = f.get('--max-count', '-n')
      if (max !== undefined) list = list.slice(0, Number(max))
      return f.has('--count') ? `${list.length}\n` : list.map((c) => `${c.oid}\n`).join('')
    }
    case 'merge-base': {
      const f = parse(args, '--is-ancestor')
      const [a, b] = f.rest.map((s) => r.rev(`${s}^{commit}`) ?? fatal(`Not a valid object name ${s}`)) as [string, string]
      if (f.has('--is-ancestor')) return { code: isAncestor(a, b) ? 0 : 1, stdout: '', stderr: '' }
      const base = mergeBase(a, b)
      return base ? `${base}\n` : { code: 1, stdout: '', stderr: '' }
    }
    case 'for-each-ref': {
      const f = parse(args, '--format= --contains=')
      const contains = f.get('--contains')
      const at = contains === undefined ? undefined : r.commit(contains)
      const refs = f.rest.length === 0 ? r.refs() : [...new Set(f.rest.flatMap((p) => r.refs(p)))].sort()
      const format = f.get('--format') ?? '%(objectname) %(objecttype)\t%(refname)'
      return refs
        .filter((x) => at === undefined || isAncestor(at, r.ref(x) as string))
        .map((x) =>
          format.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))).replace(/%\(([^)]*)\)/g, (all, k: string) => {
            if (k === 'refname') return x
            if (k === 'refname:short') return x.replace(/^refs\/(heads|remotes|tags)\//, '').replace(/\/HEAD$/, '')
            if (k === 'objectname') return r.ref(x) as string
            if (k === 'objecttype') return getObject(r.ref(x) as string)?.type ?? 'commit'
            if (k === 'committerdate:unix') return String(commitTime(readCommit(r.ref(x) as string)))
            throw new Error(`假 git 不支持格式 ${all}`)
          }) + '\n'
        )
        .join('')
    }
    case 'symbolic-ref': {
      const f = parse(args, '--short -q')
      if (f.rest.length === 2) {
        const file = join(r.commonDir, f.rest[0] as string)
        fs.mkdirSync(join(file, '..'), { recursive: true })
        fs.writeFileSync(f.rest[0] === 'HEAD' ? join(r.gitDir, 'HEAD') : file, `ref: ${f.rest[1]}\n`)
        return ''
      }
      const link = f.rest[0] === 'HEAD' ? r.headRef() : /^ref: (.*)$/m.exec(fs.existsSync(join(r.commonDir, f.rest[0] as string)) ? fs.readFileSync(join(r.commonDir, f.rest[0] as string), 'utf8') : '')?.[1]
      if (!link) return f.has('-q') ? { code: 1, stdout: '', stderr: '' } : fatal(`ref ${f.rest[0]} is not a symbolic ref`)
      return `${f.has('--short') ? link.replace(/^refs\/(heads|remotes|tags)\//, '') : link}\n`
    }
    case 'update-ref': {
      const f = parse(args, '-d')
      const [ref = '', a, b] = f.rest
      const old = f.has('-d') ? a : b
      if (old !== undefined && /^0+$/.test(old)) {
        // 全 0：必须还不存在
        if (r.ref(ref) !== undefined) return fatal(`update_ref failed for ref '${ref}': cannot lock ref '${ref}': reference already exists`)
      } else if (old !== undefined && r.rev(old) === undefined) return fatal(`${old}: not a valid old SHA1`)
      else if (old !== undefined && r.rev(old) !== r.ref(ref)) return fatal(`update_ref failed for ref '${ref}': cannot lock ref '${ref}': is at ${r.ref(ref) ?? '0'.repeat(40)} but expected ${old}`)
      if (f.has('-d')) r.deleteRef(ref)
      else r.setRef(ref, r.rev(a as string) ?? fatal(`${a}: not a valid SHA1`))
      return ''
    }
    case 'cat-file': {
      const f = parse(args, '-e -s -t -p')
      const [kind, spec] = f.rest.length === 2 ? f.rest : [undefined, f.rest[0]]
      const oid = r.rev(spec as string)
      const o = oid ? getObject(oid) : undefined
      if (!o) return f.has('-e') && oid && !/\^/.test(spec as string) ? { code: 1, stdout: '', stderr: '' } : (() => {
        const [rev = '', path] = (spec as string).split(/:(.*)/s)
        return path !== undefined && r.rev(rev || 'HEAD') ? fatal(`path '${path}' does not exist in '${rev}'`) : fatal(`Not a valid object name ${spec}`)
      })()
      if (f.has('-e')) return ''
      if (f.has('-s')) return `${o.data.length}\n`
      if (f.has('-t')) return `${o.type}\n`
      return kind === o.type || (f.has('-p') && o.type !== 'tree') ? o.data : unsupported(args)
    }
    case 'diff-tree': {
      const f = parse(args, `-r ${DIFF_FLAGS}`)
      const [a, b] = f.rest.map((s) => readTree(r.rev(`${s}^{tree}`) ?? fatal(`ambiguous argument '${s}'`))) as [Tree, Tree]
      if (!f.has('-r') || !b) return unsupported(args)
      return render(f.has('-M') ? withRenames(compare(a, b)) : compare(a, b), formatOf(f, quoteOf(r), 'raw'))
    }
    case 'hash-object': {
      const f = parse(args, '-w')
      return f.rest.map((p) => `${writeObject('blob', fs.readFileSync(resolve(r.cwd, p)))}\n`).join('')
    }
    case 'read-tree':
      if (args[1] !== '--empty' || args.length !== 2) return unsupported(args)
      r.writeIndex(new Map())
      return ''
    case 'apply': return apply(r, args)
    case 'update-index': {
      const f = parse(args, '--add --cacheinfo=')
      const [mode = '', oid = '', ...path] = (f.get('--cacheinfo') ?? unsupported(args)).split(',')
      const index = r.readIndex()
      index.set(path.join(','), [{ mode, oid }])
      r.writeIndex(index)
      return ''
    }
    case 'mv': return move(r, args)
    case 'write-tree': return `${writeTree(r.indexTree())}\n`
    case 'merge-tree': {
      const f = parse(args, '--write-tree --no-messages')
      if (!f.has('--write-tree') || !f.has('--no-messages') || f.rest.length !== 2) return unsupported(args)
      const [ours, theirs] = f.rest.map((x) => r.commit(x)) as [string, string]
      const base = mergeBase(ours, theirs)
      if (!base) return fatal('refusing to merge unrelated histories')
      const m = mergeTrees(readTree(readCommit(base).tree), readTree(readCommit(ours).tree), readTree(readCommit(theirs).tree), { ours: f.rest[0] as string, theirs: f.rest[1] as string })
      // 有冲突时真 git 还会列出冲突文件；用到它的代码只看退出码
      return m.conflicts.length > 0 ? { code: 1, stdout: '', stderr: '' } : `${writeTree(r.indexTree(m.index))}\n`
    }
    case 'commit-tree': {
      const tree = r.rev(args[1] as string) as string
      const parents: string[] = []
      let message = ''
      for (let i = 2; i < args.length; i += 2) {
        if (args[i] === '-p') parents.push(r.commit(args[i + 1] as string))
        else if (args[i] === '-m') message = args[i + 1] as string
        else return unsupported(args)
      }
      return `${writeCommit({ tree, parents, author: identity(r, 'AUTHOR'), committer: identity(r, 'COMMITTER'), message: `${message}\n` })}\n`
    }
    case 'check-ignore': {
      // 路径从命令行给，或 `-z --stdin` 从标准输入给（NUL 分隔）
      const f = parse(args, '-q -z --stdin --no-index')
      const given = f.has('--stdin') ? (input?.toString() ?? '').split('\0').filter((p) => p !== '') : [...f.rest, ...(f.paths ?? [])]
      const hits = given.filter((p) => { const rel = r.toRel(p) + (p.endsWith('/') ? '/' : ''); return (f.has('--no-index') || !r.readIndex().has(rel)) && r.isIgnored(rel) })
      return { code: hits.length > 0 ? 0 : 1, stdout: f.has('-q') ? '' : hits.map((h) => `${h}${f.has('-z') ? '\0' : '\n'}`).join(''), stderr: '' }
    }
    case 'fast-import': return fastImport(r, input ?? Buffer.alloc(0))
    default: return unsupported(args)
  }
}

/** 只支持本假 git 自己产生的文本补丁：上下文必须原样吻合，任何一处不符就整个不动 */
function apply(r: Repo, args: readonly string[]): string {
  const f = parse(args, '--whitespace=')
  const patch = fs.readFileSync(resolve(r.cwd, f.rest[0] ?? unsupported(args)), 'utf8')
  const work = new Map<string, TreeFile | undefined>()
  for (const part of patch.split(/^(?=diff --git )/m).filter((x) => x !== '')) {
    const [head = '', ...rest] = part.split(/^(?=@@ )/m)
    const path = /^diff --git a\/(.+) b\/\1$/m.exec(head)?.[1]
    if (path === undefined || /^(rename|Binary|GIT binary)/m.test(head)) throw new Error('假 git 的 apply 只支持文本改动')
    const created = /^new file mode (\d+)$/m.exec(head)?.[1]
    const old = created ? undefined : r.workFile(path)
    if (!created && !old) throw new GitError(1, `error: ${path}: No such file or directory\n`)
    if (created && r.workFile(path)) throw new GitError(1, `error: ${path}: already exists in working directory\n`)
    const src = old ? blobOf(old.oid).toString().split(/(?<=\n)/) : []
    const out: string[] = []
    let at = 0
    for (const h of rest) {
      const start = Number(/^@@ -(\d+)/.exec(h)?.[1])
      const body = h.split(/(?<=\n)/).slice(1)
      const lines = body.flatMap((l, i) => (l.startsWith('\\') ? [] : [body[i + 1]?.startsWith('\\') ? l.slice(0, -1) : l]))
      const before = lines.filter((l) => !l.startsWith('+')).map((l) => l.slice(1))
      const from = before.length === 0 ? start : start - 1
      if (src.slice(from, from + before.length).join('') !== before.join('')) throw new GitError(1, `error: patch failed: ${path}:${start}\nerror: ${path}: patch does not apply\n`)
      out.push(...src.slice(at, from), ...lines.filter((l) => !l.startsWith('-')).map((l) => l.slice(1)))
      at = from + before.length
    }
    out.push(...src.slice(at))
    const mode = created ?? /^new mode (\d+)$/m.exec(head)?.[1] ?? old?.mode ?? '100644'
    work.set(path, /^deleted file mode/m.test(head) ? undefined : { mode, oid: writeObject('blob', Buffer.from(out.join(''))) })
  }
  for (const [p, file] of work) r.writeWork(p, file)
  return ''
}

function move(r: Repo, args: readonly string[]): string {
  const f = parse(args, '-f -k')
  const [from = '', to = '', ...more] = [...f.rest, ...(f.paths ?? [])]
  if (more.length > 0) return unsupported(args)
  const src = r.toRel(from)
  let dst = r.toRel(to)
  if (fs.existsSync(r.abs(dst)) && fs.statSync(r.abs(dst)).isDirectory()) dst = join(dst, basename(src))
  const index = r.readIndex()
  const hits = [...index.keys()].filter((p) => p === src || p.startsWith(`${src}/`))
  const where = `source=${src}, destination=${dst}`
  if (!fs.existsSync(r.abs(src))) return fatal(`bad source, ${where}`)
  if (hits.length === 0) return fatal(`not under version control, ${where}`)
  if (fs.existsSync(r.abs(dst))) return fatal(`destination exists, ${where}`)
  if (!fs.existsSync(join(r.abs(dst), '..'))) return fatal(`renaming '${src}' failed: No such file or directory`)
  fs.renameSync(r.abs(src), r.abs(dst))
  for (const p of hits) {
    index.set(dst + p.slice(src.length), index.get(p) as IndexEntry[])
    index.delete(p)
  }
  r.writeIndex(index)
  return ''
}

/** 只支持测试辅助用的那一种写法：在一个分支上提交若干内联文件 */
function fastImport(r: Repo, input: Buffer): string {
  let i = 0
  const line = (): string => {
    const j = input.indexOf(10, i)
    const s = input.subarray(i, j).toString()
    i = j + 1
    return s
  }
  const data = (): Buffer => {
    const n = Number(/^data (\d+)$/.exec(line())?.[1])
    const d = input.subarray(i, i + n)
    i += n
    if (input[i] === 10) i++
    return d
  }
  while (i < input.length) {
    const ref = /^commit (.*)$/.exec(line())?.[1]
    const committer = /^committer (.*)$/.exec(line())?.[1]
    if (!ref || !committer) throw new Error('假 git 不支持这种 fast-import 输入')
    const message = data().toString()
    const parent = r.commit(/^from (.*)$/.exec(line())?.[1] as string)
    const tree = new Map(treeOf(parent))
    while (i < input.length && input[i] === 77) {
      const [, mode = '', path = ''] = /^M (\d+) inline (.*)$/.exec(line()) ?? []
      tree.set(path, { mode, oid: writeObject('blob', data()) })
    }
    r.setRef(ref, writeCommit({ tree: writeTree(tree), parents: [parent], author: committer, committer, message }))
    while (input[i] === 10) i++
  }
  return ''
}
