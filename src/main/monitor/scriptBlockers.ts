/**
 * 监视脚本能不能换运行目录（D-161「改进二」，TK-660）：旧 Monitor 的脚本在自己的 worktree 里运行，改到 Monitor 数据目录前，
 * 先看它依不依赖原来的目录。宁可错留不可错迁：有依赖、或看不出来的写法一律算作依赖，保持原样并把原因告诉用户。
 */
import { commandReasons } from './commandBlockers'

/** 默认对当前目录动手的命令：出现就按依赖原目录处理。 */
const CWD_COMMANDS = ['volta', 'yarn', 'npm', 'npx', 'pnpm', 'make', 'gh', 'glab', 'cargo', 'go', 'mvn', 'gradle', 'docker-compose']
const COMMAND_START = String.raw`(?:^|[;&|(!]|\$\(|\b(?:then|do|else|if|elif|while|until|exec|time|nohup|xargs)\s)\s*`
const FILE_EXT = /\.(?:sh|bash|js|mjs|cjs|ts|py|rb|json|jsonl|log|md|txt|yml|yaml|toml|conf|cfg|csv|tsv|pid|lock|state|db|sqlite|out|err)$/i

/** 去掉整行注释与行尾注释（引号里的 `#` 保留）。 */
function stripComments(script: string): string[] {
  return script.split('\n').map((line) => {
    let quote = ''
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (quote) {
        if (c === quote) quote = ''
        else if (c === '\\' && quote === '"') i++
      } else if (c === '"' || c === "'") quote = c
      else if (c === '\\') i++
      else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
    }
    return line
  })
}

/** `git` 明确指定了目录（绝对路径，或指向仓库 / 主工作目录的环境变量）。 */
const GIT_EXPLICIT = /^\s*(?:-C\s+|--git-dir[=\s])["']?(?:\/|~\/|\$HOME\/|\$\{?FLAGSHIP_(?:REPO|INTEGRATION_DIR)\}?)/

/** 一个词看起来是不是相对路径。 */
function relativePath(word: string, entries: ReadonlySet<string>): boolean {
  let w = word.replace(/^(?:--?[\w-]+=|[A-Za-z_]\w*=)/, '')
  w = w.replace(/^["']+|["']+$/g, '')
  if (w === '' || w.startsWith('-')) return false
  if (w === 'console.log') return false // JS 内联代码
  if (w === '..' || w.startsWith('./') || w.startsWith('../')) return true
  if (w === '.') return true
  if (/^[/~$]/.test(w) || w.includes('://')) return false
  if (/^(?:application|text|image|multipart)\//.test(w)) return false // HTTP 内容类型
  if (/^s([/|#]).*\1.*\1[a-z]*$/.test(w)) return false // sed 替换式
  if (entries.has(w.split('/')[0])) return true
  return w.includes('/') ? /^[\w.@-]+(?:\/[\w.@*-]*)+$/.test(w) : FILE_EXT.test(w) && /^[\w.@*-]+$/.test(w)
}

/**
 * 脚本依赖原运行目录的原因；空数组 = 可以换目录。
 * `entries` 是原目录顶层的文件与目录名：脚本里直接写了其中的名字（如 `cat VERSION`）也算依赖。
 */
export function monitorScriptBlockers(script: string, o: { oldDir: string; entries: readonly string[] }): string[] {
  const reasons = new Set<string>()
  const entries = new Set(o.entries.filter((e) => e !== '.git' && e !== 'test'))
  for (const line of stripComments(script)) {
    if (line.trim() === '') continue
    if (line.includes(o.oldDir)) reasons.add('写死了原 worktree 的路径')
    if (/\$\{?FLAGSHIP_WORKTREE\b/.test(line)) reasons.add('用了 $FLAGSHIP_WORKTREE')
    if (/\$\{?(?:PWD|OLDPWD)\b/.test(line) || new RegExp(`${COMMAND_START}pwd\\b`).test(line)) reasons.add('读取了当前目录（pwd / $PWD）')
    if (new RegExp(`${COMMAND_START}eval\\b`).test(line)) reasons.add('用了 eval，判断不了')
    for (const m of line.matchAll(new RegExp(`${COMMAND_START}git\\b`, 'g'))) {
      if (!GIT_EXPLICIT.test(line.slice(m.index + m[0].length))) reasons.add('直接运行 git')
    }
    const cmd = new RegExp(`${COMMAND_START}(${CWD_COMMANDS.join('|')})(?=\\s|$)`).exec(line)?.[1]
    if (cmd) reasons.add(`运行了 ${cmd}（默认作用于当前目录）`)
    if (new RegExp(`${COMMAND_START}find\\s+(?!["']?[/~$])`).test(line)) reasons.add('find 从当前目录查找')
    // `-name '*.log'` 这类是匹配模式，不是路径
    const words = line.replace(/(?:-i?name|-i?path|--include|--exclude)(?:\s+|=)(?:"[^"]*"|'[^']*'|\S+)/g, ' ')
    const rel = words.split(/[\s;|&<>()`]+/).find((w) => relativePath(w, entries))
    if (rel) reasons.add(`用了相对路径（${rel.slice(0, 60)}）`)
  }
  for (const reason of commandReasons(script)) reasons.add(reason)
  return [...reasons]
}
