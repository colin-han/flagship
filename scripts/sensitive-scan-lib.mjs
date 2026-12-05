// 敏感信息扫描的纯逻辑（便于单测）。命令行入口见 scripts/sensitive-scan.mjs。
// 仓库是公开的：敏感词清单只存在本机仓库外（默认 ~/.config/flagship/sensitive-patterns.txt），
// 绝不进仓库；这里只负责解析清单、扫描 diff / git log 输出。

/**
 * @typedef {{ source: string; re: RegExp; line: number }} Pattern
 * @typedef {{ commit?: string; where: string; pattern: string; text: string }} Finding
 */

/**
 * 解析清单：每行一个 JS 正则；空行与 # 开头的行忽略。
 * 写成 `/源/标志` 时带标志（如 `/foo/i` 忽略大小写），否则按原样区分大小写。
 * @param {string} text
 * @returns {{ patterns: Pattern[]; errors: string[] }}
 */
export function parsePatterns(text) {
  /** @type {Pattern[]} */
  const patterns = []
  /** @type {string[]} */
  const errors = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const s = raw.trim()
    if (s === '' || s.startsWith('#')) return
    const m = /^\/(.+)\/([a-z]*)$/.exec(s)
    const src = m ? m[1] : s
    const flags = (m ? m[2] : '').replace(/[gy]/g, '')
    try {
      patterns.push({ source: s, re: new RegExp(src, flags), line: i + 1 })
    } catch (e) {
      errors.push(`第 ${i + 1} 行不是合法的正则：${e instanceof Error ? e.message : String(e)}`)
    }
  })
  return { patterns, errors }
}

/**
 * @param {string} text
 * @param {readonly Pattern[]} patterns
 * @returns {Pattern | undefined}
 */
const firstHit = (text, patterns) => patterns.find((p) => p.re.test(text))

const clip = (s) => (s.length > 160 ? `${s.slice(0, 157)}...` : s)

/**
 * 扫描统一 diff（`git diff -U0` 或 `git log -p` 的一段）：只看新增行与新文件路径。
 * @param {string} diff
 * @param {readonly Pattern[]} patterns
 * @param {string} [commit]
 * @returns {Finding[]}
 */
export function scanDiff(diff, patterns, commit) {
  /** @type {Finding[]} */
  const out = []
  let file = ''
  let lineNo = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4).replace(/^b\//, '')
      if (file !== '/dev/null') {
        const p = firstHit(file, patterns)
        if (p) out.push({ commit, where: `${file}（文件路径）`, pattern: p.source, text: clip(file) })
      }
      continue
    }
    if (line.startsWith('rename to ')) {
      const to = line.slice('rename to '.length)
      const p = firstHit(to, patterns)
      if (p) out.push({ commit, where: `${to}（文件路径）`, pattern: p.source, text: clip(to) })
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      lineNo = Number(hunk[1])
      continue
    }
    if (line.startsWith('+')) {
      const body = line.slice(1)
      const p = firstHit(body, patterns)
      if (p) out.push({ commit, where: `${file}:${lineNo}`, pattern: p.source, text: clip(body.trim()) })
      lineNo++
    }
  }
  return out
}

/** git log 每个提交前的分隔标记（scripts/sensitive-scan.mjs 用同样的 --format）。 */
export const COMMIT_MARK = '\u001eFLAGSHIP-SCAN-COMMIT\u001f'
export const BODY_END = '\u001eFLAGSHIP-SCAN-BODY-END\u001f'

/**
 * 扫描 `git log -p --format=<COMMIT_MARK>%H%n%B<BODY_END>` 的输出：提交信息 + 各提交新增内容。
 * @param {string} log
 * @param {readonly Pattern[]} patterns
 * @returns {Finding[]}
 */
export function scanLog(log, patterns) {
  /** @type {Finding[]} */
  const out = []
  for (const chunk of log.split(COMMIT_MARK)) {
    if (chunk.trim() === '') continue
    const nl = chunk.indexOf('\n')
    const sha = (nl === -1 ? chunk : chunk.slice(0, nl)).trim()
    const short = sha.slice(0, 7)
    const rest = nl === -1 ? '' : chunk.slice(nl + 1)
    const end = rest.indexOf(BODY_END)
    const body = end === -1 ? rest : rest.slice(0, end)
    const diff = end === -1 ? '' : rest.slice(end + BODY_END.length)
    for (const l of body.split('\n')) {
      const p = firstHit(l, patterns)
      if (p) out.push({ commit: short, where: '提交信息', pattern: p.source, text: clip(l.trim()) })
    }
    out.push(...scanDiff(diff, patterns, short))
  }
  return out
}

/**
 * @param {readonly Finding[]} findings
 * @returns {string}
 */
export function formatFindings(findings) {
  return findings
    .map((f) => `  ${f.commit ? `${f.commit} ` : ''}${f.where}  命中 ${f.pattern}\n      ${f.text}`)
    .join('\n')
}
