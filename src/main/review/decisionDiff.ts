/**
 * 审查用的改动（TK-556）：两个提交之间的 diff，每行标上行号——模型照着引用，程序照着核对
 * 「文件和行确实在这次改动里」。新增 / 删除行标新文件里的行号；整个删掉的文件用旧行号。
 */
import { execBounded } from '../proc/boundedExec'
import { isSecretPath } from '../session/secretPaths'

export interface ChangedFile {
  path: string
  /** 标了行号的 diff 正文（二进制等没有内容的为一句说明） */
  text: string
  /** 改动行的行号 */
  lines: Set<number>
  /** 命中密钥清单：只有文件名，内容不给审查看 */
  withheld?: true
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** prefix：子仓库里的文件，路径前加上它的目录 */
export function parseDiff(diff: string, prefix = ''): ChangedFile[] {
  const files: ChangedFile[] = []
  for (const block of diff.split(/^diff --git /m).slice(1)) {
    const rows = block.split('\n')
    const head = rows.findIndex((r) => HUNK.test(r))
    const header = head < 0 ? rows : rows.slice(0, head)
    const named = (prefix: string): string | undefined => {
      const row = header.find((r) => r.startsWith(prefix))
      const path = row?.slice(prefix.length).replace(/\t$/, '')
      return path === undefined || path === '/dev/null' ? undefined : path.slice(2)
    }
    const deleted = header.includes('+++ /dev/null') || header.some((r) => r.startsWith('deleted file mode'))
    // 没有 ---/+++ 行（二进制、空文件、只改权限）时从首行取：不识别改名，两边路径相同
    const first = /^a\/(.*) b\/\1$/.exec(rows[0] ?? '')
    const own = named('+++ ') ?? named('--- ') ?? first?.[1]
    if (own === undefined) continue
    const path = `${prefix}${own}`
    const lines = new Set<number>()
    const out: string[] = []
    let oldLine = 0
    let newLine = 0
    for (const row of head < 0 ? [] : rows.slice(head)) {
      const h = HUNK.exec(row)
      if (h) {
        oldLine = Number(h[1])
        newLine = Number(h[3])
        out.push(row)
        continue
      }
      const mark = row[0]
      if (mark !== '+' && mark !== '-' && mark !== ' ') continue
      const n = deleted ? oldLine : newLine
      out.push(`${String(n).padStart(5)} ${mark} ${row.slice(1)}`)
      if (mark !== ' ') lines.add(n)
      if (mark !== '+') oldLine++
      if (mark !== '-') newLine++
    }
    const note = deleted ? '（整个文件被删除，行号是删除前的）' : head < 0 ? '（没有可显示的文本改动）' : ''
    // 只读 agent 读不了的文件，改动里的内容也不给
    if (isSecretPath(own)) files.push({ path, text: `=== ${path} （密钥或凭据文件，内容不提供）`, lines, withheld: true })
    else files.push({ path, text: [`=== ${path} ${note}`.trimEnd(), ...out].join('\n'), lines })
  }
  return files
}

const git = async (cwd: string, args: string[], signal?: AbortSignal): Promise<string> =>
  (await execBounded('git', ['-c', 'core.quotePath=false', ...args], { cwd, maxBuffer: 256 * 1024 * 1024, ...(signal ? { signal } : {}) })).stdout

/** 不跑外部 diff / textconv：改动内容不可信。 */
export async function readChanges(cwd: string, base: string, head: string, signal?: AbortSignal, prefix?: string): Promise<ChangedFile[]> {
  return parseDiff(await git(cwd, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--end-of-options', base, head, '--'], signal), prefix)
}

/** 某个提交里的文件内容；不存在返回 undefined。 */
export async function readFileAt(cwd: string, commit: string, path: string): Promise<string | undefined> {
  return git(cwd, ['show', '--no-textconv', '--end-of-options', `${commit}:${path}`]).catch(() => undefined)
}
