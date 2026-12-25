/** 假 git 的文本部分（TK-576）：按行比较、补丁、三方合并、忽略规则、路径引号。 */

export const splitLines = (s: string): string[] => s.match(/[^\n]*\n|[^\n]+$/g) ?? []
export const isBinary = (b: Buffer): boolean => b.subarray(0, 8000).includes(0)

/** 最长公共子序列的配对（Myers），返回 [a 的行号, b 的行号] */
export function matchLines(a: readonly string[], b: readonly string[]): [number, number][] {
  const max = a.length + b.length
  let v = new Map<number, number>([[1, 0]])
  const trace: Map<number, number>[] = []
  for (let d = 0; d <= max; d++) {
    const next = new Map(v)
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? (v.get(k + 1) ?? 0) : (v.get(k - 1) ?? 0) + 1
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++
      next.set(k, x)
      if (x >= a.length && x - k >= b.length) {
        trace.push(v)
        return backtrack(trace, a, b)
      }
    }
    trace.push(v)
    v = next
  }
  return []
}

function backtrack(trace: readonly Map<number, number>[], a: readonly string[], b: readonly string[]): [number, number][] {
  const out: [number, number][] = []
  let x = a.length
  let y = b.length
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d] as Map<number, number>
    const k = x - y
    const pk = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? k + 1 : k - 1
    const px = d === 0 ? 0 : (v.get(pk) ?? 0)
    const py = d === 0 ? 0 : px - pk
    while (x > px && y > py && a[x - 1] === b[y - 1]) out.push([--x, --y])
    x = px
    y = py
  }
  return out.reverse()
}

interface Change {
  a: number
  aEnd: number
  b: number
  bEnd: number
}

function changes(a: readonly string[], b: readonly string[]): Change[] {
  const out: Change[] = []
  let x = 0
  let y = 0
  for (const [i, j] of [...matchLines(a, b), [a.length, b.length] as [number, number]]) {
    if (i > x || j > y) out.push({ a: x, aEnd: i, b: y, bEnd: j })
    x = i + 1
    y = j + 1
  }
  return out
}

export function countChanges(a: string, b: string): { added: number; removed: number } {
  const c = changes(splitLines(a), splitLines(b))
  return { added: c.reduce((n, x) => n + x.bEnd - x.b, 0), removed: c.reduce((n, x) => n + x.aEnd - x.a, 0) }
}

/** 补丁正文（`@@` 开始的部分），上下文 3 行 */
export function hunks(aText: string, bText: string): string {
  const a = splitLines(aText)
  const b = splitLines(bText)
  const groups: Change[][] = []
  for (const c of changes(a, b)) {
    const last = groups.at(-1)
    if (last && c.a - (last.at(-1) as Change).aEnd <= 6) last.push(c)
    else groups.push([c])
  }
  const line = (mark: string, s: string): string => (s.endsWith('\n') ? mark + s : `${mark}${s}\n\\ No newline at end of file\n`)
  const range = (start: number, n: number): string => (n === 1 ? String(start + 1) : `${n === 0 ? start : start + 1},${n}`)
  return groups
    .map((g) => {
      const first = g[0] as Change
      const last = g.at(-1) as Change
      const from = Math.max(0, first.a - 3)
      const to = Math.min(a.length, last.aEnd + 3)
      const bFrom = first.b - (first.a - from)
      const bTo = last.bEnd + (to - last.aEnd)
      let body = ''
      let x = from
      for (const c of g) {
        for (; x < c.a; x++) body += line(' ', a[x] as string)
        for (; x < c.aEnd; x++) body += line('-', a[x] as string)
        for (let y = c.b; y < c.bEnd; y++) body += line('+', b[y] as string)
      }
      for (; x < to; x++) body += line(' ', a[x] as string)
      // 函数名提示：往前找第一个以字母、下划线或 $ 开头的行
      let hint = ''
      for (let i = from - 1; i >= 0 && !hint; i--) if (/^[A-Za-z_$]/.test(a[i] as string)) hint = ` ${(a[i] as string).trimEnd().slice(0, 80)}`
      return `@@ -${range(from, to - from)} +${range(bFrom, bTo - bFrom)} @@${hint}\n${body}`
    })
    .join('')
}

/** 三方合并；两边改了同一处或相邻的行就算冲突，写入与 git 相同的冲突标记 */
export function merge3(base: string, ours: string, theirs: string, labels: { ours: string; theirs: string }): { text: string; conflict: boolean } {
  const [o, a, b] = [splitLines(base), splitLines(ours), splitLines(theirs)]
  const ma = new Map(matchLines(o, a))
  const mb = new Map(matchLines(o, b))
  let out = ''
  let conflict = false
  let [i, x, y] = [0, 0, 0]
  const flush = (iEnd: number, xEnd: number, yEnd: number): void => {
    const oc = o.slice(i, iEnd).join('')
    let as = a.slice(x, xEnd)
    let bs = b.slice(y, yEnd)
    const [at, bt] = [as.join(''), bs.join('')]
    if (at === bt || bt === oc) out += at
    else if (at === oc) out += bt
    else {
      conflict = true
      let head = ''
      let tail = ''
      while (as.length > 0 && bs.length > 0 && as[0] === bs[0]) {
        head += as[0] as string
        as = as.slice(1)
        bs = bs.slice(1)
      }
      while (as.length > 0 && bs.length > 0 && as.at(-1) === bs.at(-1)) {
        tail = (as.at(-1) as string) + tail
        as = as.slice(0, -1)
        bs = bs.slice(0, -1)
      }
      const nl = (s: string): string => (s === '' || s.endsWith('\n') ? s : `${s}\n`)
      out += `${head}<<<<<<< ${labels.ours}\n${nl(as.join(''))}=======\n${nl(bs.join(''))}>>>>>>> ${labels.theirs}\n${tail}`
    }
  }
  for (let k = 0; k < o.length; k++) {
    const p = ma.get(k)
    const q = mb.get(k)
    if (p === undefined || q === undefined) continue
    flush(k, p, q)
    out += o[k] as string
    ;[i, x, y] = [k + 1, p + 1, q + 1]
  }
  flush(o.length, a.length, b.length)
  return { text: out, conflict }
}

/** git 对特殊字符和（core.quotePath 时）非 ASCII 路径的引号写法 */
export function quotePath(p: string, quoteUnicode: boolean): string {
  let out = ''
  let quoted = false
  for (const byte of Buffer.from(p)) {
    const c = String.fromCharCode(byte)
    const named: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\t': '\\t', '\r': '\\r' }
    if (named[c]) out += named[c]
    else if (byte < 0x20 || byte === 0x7f || (byte >= 0x80 && quoteUnicode)) out += `\\${byte.toString(8).padStart(3, '0')}`
    else {
      out += c
      continue
    }
    quoted = true
  }
  return quoted ? `"${out}"` : p
}

interface IgnoreRule {
  test: (path: string) => boolean
  negate: boolean
  dirOnly: boolean
}

/** 一个 .gitignore 文件的规则；base 是它所在目录（相对仓库根目录，空串为根） */
export function parseIgnore(text: string, base: string): IgnoreRule[] {
  return text.split('\n').flatMap((raw): IgnoreRule[] => {
    let line = raw.replace(/\r$/, '').replace(/(?<!\\) +$/, '')
    if (line === '' || line.startsWith('#')) return []
    const negate = line.startsWith('!')
    if (negate) line = line.slice(1)
    const dirOnly = line.endsWith('/')
    if (dirOnly) line = line.slice(0, -1)
    const anchored = line.includes('/')
    line = line.replace(/^\//, '')
    if (/[[\]\\]/.test(line)) throw new Error(`假 git 不支持这种忽略规则：${raw}`)
    const re = line
      .split(/(\*\*\/|\/\*\*$|\*|\?)/)
      .map((s) => (s === '**/' ? '(?:.*/)?' : s === '/**' ? '/.*' : s === '*' ? '[^/]*' : s === '?' ? '[^/]' : s.replace(/[.+^${}()|]/g, '\\$&')))
      .join('')
    const full = new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}$`)
    return [{ negate, dirOnly, test: (p) => (base === '' ? full.test(p) : p.startsWith(`${base}/`) && full.test(p.slice(base.length + 1))) }]
  })
}
/** 后面的规则优先；只判断这一个路径，父目录由调用方先判断 */
export const ignoredBy = (rules: readonly IgnoreRule[], path: string, isDir: boolean): boolean => rules.findLast((r) => (isDir || !r.dirOnly) && r.test(path))?.negate === false
export type { IgnoreRule }
