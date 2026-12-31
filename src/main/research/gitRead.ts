/**
 * 调研助手的 git 只读查询：参数由 app 拼，助手只能给提交、路径、作者这类值，给不了选项。
 * 只读提交里的内容，不看工作区；命中密钥清单的文件一律不给。
 */
import { readChanges, readFileAt } from '../review/mergeReviewDiff'
import { execBounded } from '../proc/boundedExec'
import { hasControlChar, isSecretPath } from '../session/secretPaths'

export type GitText = (cwd: string, args: string[]) => Promise<string>

/** 仓库配置里可能指向外部程序的一律关掉；不刷新索引、不联网补对象、路径按字面理解。 */
const SAFE_CONFIG = ['--no-pager', '-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'core.hooksPath=/dev/null']
const SAFE_ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0' }

export const safeGit: GitText = async (cwd, args) => (await execBounded('git', [...SAFE_CONFIG, ...args], { cwd, env: { ...process.env, ...SAFE_ENV }, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 })).stdout

const REF_RE = /^(?!-)(?!.*\.\.)[\w./@{}^~+#-]{1,200}$/u

/** 相对仓库根目录的路径。 */
export function checkPath(path: string): string {
  const p = path.replace(/^\.\//, '').replace(/\/+$/, '')
  if (p === '' || p.startsWith('/') || p.startsWith('-') || hasControlChar(p) || p.split('/').includes('..')) throw new Error(`路径不合法：${path}（要用相对仓库根目录的路径）`)
  if (isSecretPath(p) || /(?:^|\/)\.git(?:\/|$)/i.test(p)) throw new Error(`${p} 可能含密钥，不能读取`)
  return p
}

const oneLine = (v: string, what: string): string => {
  if (v === '' || v.length > 200 || hasControlChar(v)) throw new Error(`${what}不合法`)
  return v
}

export interface GitLogInput {
  ref?: string
  path?: string
  grep?: string
  author?: string
  since?: string
  until?: string
  limit?: number
  stat?: boolean
}

export class GitReader {
  constructor(
    private readonly cwd: string,
    private readonly git: GitText = safeGit
  ) {}

  /** 提交、分支、tag 名 → 提交号。 */
  async resolve(ref: string): Promise<string> {
    if (!REF_RE.test(ref)) throw new Error(`提交或分支名不合法：${ref}`)
    const out = await this.git(this.cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).catch(() => '')
    const sha = out.trim()
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`找不到提交或分支：${ref}`)
    return sha
  }

  /** 当前分支与本地、远端分支，每个附最新提交。 */
  async branches(): Promise<string> {
    const current = await this.git(this.cwd, ['symbolic-ref', '--short', '--quiet', 'HEAD']).then((o) => o.trim(), () => '')
    const list = (await this.git(this.cwd, ['for-each-ref', '--format=%(refname:short)  %(objectname:short) %(committerdate:iso-strict-local)  %(subject)', 'refs/heads', 'refs/remotes'])).trimEnd()
    return `当前分支：${current || '（游离 HEAD）'}\n\n${list || '（还没有任何提交）'}`
  }

  async log(i: GitLogInput): Promise<string> {
    const sha = await this.resolve(i.ref ?? 'HEAD')
    const args = ['log', '--no-color', '--no-ext-diff', '--no-textconv', '--date=iso-strict-local', '--format=%h %ad %an%n  %s', `--max-count=${Math.min(Math.max(1, Math.floor(i.limit ?? 30)), 300)}`]
    if (i.grep !== undefined) args.push('--fixed-strings', '--regexp-ignore-case', `--grep=${oneLine(i.grep, '搜索文字')}`)
    if (i.author !== undefined) args.push(`--author=${oneLine(i.author, '作者')}`)
    if (i.since !== undefined) args.push(`--since=${oneLine(i.since, '起始时间')}`)
    if (i.until !== undefined) args.push(`--until=${oneLine(i.until, '截止时间')}`)
    if (i.stat) args.push('--stat=160', '--no-renames')
    return this.git(this.cwd, [...args, '--end-of-options', sha, '--', ...(i.path !== undefined ? [checkPath(i.path)] : [])])
  }

  private async parentOf(sha: string): Promise<string> {
    const parents = (await this.git(this.cwd, ['rev-list', '--parents', '--max-count=1', '--end-of-options', sha])).trim().split(' ')
    return parents[1] ?? (await this.git(this.cwd, ['hash-object', '-t', 'tree', '/dev/null'])).trim()
  }

  /** 两个提交之间的改动，每行标了行号；可只看某个文件或目录。 */
  async changes(base: string, head: string, path?: string): Promise<{ files: string[]; text: string }> {
    const only = path === undefined ? undefined : checkPath(path)
    const all = await readChanges(this.cwd, base, head)
    const picked = all.filter((f) => only === undefined || f.path === only || f.path.startsWith(`${only}/`))
    const open = picked.filter((f) => !isSecretPath(f.path))
    const hidden = picked.length - open.length
    return { files: open.map((f) => f.path), text: [...open.map((f) => f.text), ...(hidden > 0 ? [`（另有 ${hidden} 个可能含密钥的文件没有显示）`] : [])].join('\n\n') }
  }

  async diff(from: string, to: string, path?: string): Promise<string> {
    const [a, b] = await Promise.all([this.resolve(from), this.resolve(to)])
    return (await this.changes(a, b, path)).text || '（没有改动）'
  }

  /** 一个提交：给了路径且不看改动时是那个版本的文件内容，否则是提交说明与改动。 */
  async show(commit: string, o: { path?: string; file?: boolean }): Promise<string> {
    const sha = await this.resolve(commit)
    if (o.file) {
      if (o.path === undefined) throw new Error('看文件内容要给 path')
      const p = checkPath(o.path)
      const text = await readFileAt(this.cwd, sha, p)
      if (text === undefined) throw new Error(`${commit} 里没有 ${p}`)
      return text.split('\n').map((l, i) => `${String(i + 1).padStart(5)}  ${l}`).join('\n')
    }
    const head = await this.git(this.cwd, ['log', '--max-count=1', '--no-color', '--date=iso-strict-local', '--format=提交 %H%n父提交 %P%n作者 %an%n时间 %ad%n%n%B', '--end-of-options', sha, '--'])
    return `${head.trimEnd()}\n\n${(await this.changes(await this.parentOf(sha), sha, o.path)).text || '（没有改动）'}`
  }

  async blame(path: string, o: { ref?: string; from?: number; to?: number }): Promise<string> {
    const p = checkPath(path)
    const sha = await this.resolve(o.ref ?? 'HEAD')
    const from = Math.max(1, Math.floor(o.from ?? 1))
    const to = Math.max(from, Math.floor(o.to ?? from + 199))
    return this.git(this.cwd, ['blame', '--no-textconv', '--date=short', '-L', `${from},${to}`, sha, '--', p])
  }

  /** 查看目标：分支 → 从主工作分支分出来之后的全部改动；提交 → 这一个提交的改动。 */
  async target(ref: string, mainBranch: string): Promise<{ base: string; head: string; note: string }> {
    const head = await this.resolve(ref)
    const isBranch = await this.git(this.cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${ref}`]).then((o) => o.trim() !== '', () => false)
    if (!isBranch) return { base: await this.parentOf(head), head, note: `提交 ${head}` }
    const base = (await this.git(this.cwd, ['merge-base', '--end-of-options', `refs/heads/${mainBranch}`, head])).trim()
    return { base, head, note: `分支 ${ref}（${head}）相对 ${mainBranch} 的改动，起点 ${base}` }
  }
}

/** 导出用：最近 2000 个提交（不含正文），每个附改动文件与行数；可能含密钥的文件不列。 */
export async function commitRows(cwd: string, git: GitText = safeGit, max = 2000): Promise<unknown[]> {
  const out = await git(cwd, ['log', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '--date=iso-strict-local', '--format=%x1e%H%x1f%ad%x1f%an%x1f%s', `--max-count=${max}`, 'HEAD', '--'])
  return out
    .split('\u001e')
    .slice(1)
    .map((block) => {
      const [head, ...rest] = block.split('\n')
      const [hash, date, author, subject] = head.split('\u001f')
      const files = rest.flatMap((l) => {
        const [add, del, path] = l.split('\t')
        return path === undefined || isSecretPath(path) ? [] : [[Number(add) || 0, Number(del) || 0, path]]
      })
      return { hash, date, author, subject, files }
    })
    .reverse()
}
