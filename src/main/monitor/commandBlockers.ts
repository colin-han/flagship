/**
 * 逐条命令判断监视脚本读不读当前目录（TK-672 / TK-674）：相对路径参数与重定向、不带路径的列目录 / 搜索、通配符、
 * 解释器内联代码、转调的命令、自定义程序。宁可错留不可错迁：看不出来的一律算作依赖。
 */
import { analyzeAwk } from './awkBlockers'
import { safePython, shadowedModule } from './pythonInline'
import { parseShellCommands, type ShellCommand, type ShellWord } from './shellCommands'

/** 默认对当前目录动手的命令：出现就按依赖原目录处理。 */
export const CWD_COMMANDS = ['volta', 'yarn', 'npm', 'npx', 'pnpm', 'make', 'gh', 'glab', 'cargo', 'go', 'mvn', 'gradle', 'docker-compose']
/** `git` 明确指定了目录（绝对路径，或指向仓库 / 主工作目录的环境变量）。 */
export const GIT_EXPLICIT = /^\s*(?:-C\s+|--git-dir[=\s])["']?(?:\/|~\/|\$HOME\/|\$\{?FLAGSHIP_(?:REPO|INTEGRATION_DIR)\}?)/
const FILE_EXT = /\.(?:sh|bash|js|mjs|cjs|ts|py|rb|json|jsonl|log|md|txt|yml|yaml|toml|conf|cfg|csv|tsv|pid|lock|state|db|sqlite|out|err)$/i

/** 绝对路径、`~`、变量开头的写法不随当前目录变；`{}` 是 find / xargs 的占位。 */
const anchored = (text: string): boolean => /^[/~$]/.test(text) || text.includes('://') || text === '{}'

/** 一个词看起来是不是相对路径（用在不知道参数含义的地方）。 */
function relativePath(word: string, entries: ReadonlySet<string>): boolean {
  const w = word.replace(/^(?:--?[\w-]+=|[A-Za-z_]\w*=)/, '')
  if (w === '' || w.startsWith('-')) return false
  if (w === '.' || w === '..' || w.startsWith('./') || w.startsWith('../')) return true
  if (anchored(w)) return false
  if (/^(?:application|text|image|multipart)\//.test(w)) return false // HTTP 内容类型
  if (entries.has(w.split('/')[0] as string)) return true
  return w.includes('/') ? /^[\w.@-]+(?:\/[\w.@*-]*)+$/.test(w) : FILE_EXT.test(w) && /^[\w.@*-]+$/.test(w)
}

/** shell 关键字与常见系统命令：自己不会去读当前目录（读哪里看参数，另行检查）。 */
const KNOWN_COMMANDS = new Set(
  (
    '. [ [[ { } ! : then do else elif fi done esac if while until for case select function in coproc ' +
    'alias bg break builtin cd command continue declare dirs disown echo eval exit export false fg getopts hash ' +
    'jobs kill let local logout mapfile popd printf pushd pwd read readarray readonly return set shift shopt ' +
    'source suspend test times trap true type typeset ulimit umask unalias unset wait ' +
    'ag awk basename bc caffeinate cat chmod chown cksum cmp column comm cp curl cut date dd df diff dig dirname ' +
    'du egrep env expr fd fdfind fgrep file find flock fold grep gsed gawk gdate head hostname id ioreg iostat ' +
    'jq launchctl less ln logger ls lsof md5 md5sum mkdir mkfifo mktemp more mv nc netstat nice nl nohup nslookup ' +
    'od openssl osascript paste pgrep ping pkill pmset ps readlink realpath rev rg rm rmdir say scp sed seq ' +
    'shasum sha1sum sha256sum sleep sort split ssh stat stdbuf strings sudo sw_vers sysctl tac tail tee ' +
    'terminal-notifier time timeout top touch tr tree uname uniq uptime vm_stat wc which who whoami xargs xxd yes ' +
    // 另有专门规则的命令
    'git volta yarn npm npx pnpm make gh glab cargo go mvn gradle docker-compose ' +
    'python python2 python3 node perl ruby bash sh zsh'
  ).split(' ')
)
const SYSTEM_DIR = /^(?:\/usr)?(?:\/local)?\/s?bin\/|^\/opt\/homebrew\/s?bin\//
const INTERPRETER = /^(?:python[\d.]*|node|perl|ruby|bash|sh|zsh|deno|bun|osascript)$/
const SHELLS = new Set(['bash', 'sh', 'zsh'])

/** 前面的包装命令，以及它们带值的选项。 */
const WRAPPERS: Record<string, RegExp | undefined> = {
  xargs: /^-[IJnPLsdEaR]$/,
  timeout: /^-[ks]$/,
  nice: /^-n$/,
  sudo: /^-[ug]$/,
  env: /^-u$/,
  nohup: undefined,
  command: undefined,
  exec: undefined,
  time: undefined,
  stdbuf: undefined,
  builtin: undefined,
  caffeinate: /^-[tw]$/,
  flock: /^-[wE]$/,
  then: undefined,
  do: undefined,
  else: undefined,
  elif: undefined,
  if: undefined,
  while: undefined,
  until: undefined,
  '!': undefined,
  '{': undefined
}

/** 去掉赋值前缀与包装命令，返回真正运行的命令和参数。 */
function unwrap(words: ShellWord[]): ShellWord[] {
  let i = 0
  for (;;) {
    while (i < words.length && /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(words[i].text)) i++
    const name = words[i]?.text
    if (name === undefined || !Object.hasOwn(WRAPPERS, name)) return words.slice(i)
    const valued = WRAPPERS[name]
    i++
    while (i < words.length && words[i].text.startsWith('-')) i += valued?.test(words[i].text) ? 2 : 1
    if (name === 'timeout' || name === 'flock') i++
  }
}

/** 选项和纯数字之外的参数。 */
const operands = (args: ShellWord[]): ShellWord[] => args.filter((a) => !a.text.startsWith('-') && !/^\d+[smhd]?$/.test(a.text))

interface SearchSpec {
  /** 带值的短选项字母 */
  valued: string
  /** 带值的长选项 */
  long: RegExp
}

const SEARCH: Record<string, SearchSpec> = {
  grep: { valued: 'efmABCdD', long: /^--(?:regexp|file|max-count|after-context|before-context|context)$/ },
  rg: {
    valued: 'efgtTABCmjMEr',
    long: /^--(?:regexp|file|glob|iglob|type|type-not|after-context|before-context|context|max-count|max-depth|threads|replace|encoding|sort)$/
  },
  ag: { valued: 'ABCGm', long: /^--(?:ignore|ignore-dir|depth|file-search-regex|max-count)$/ },
  fd: { valued: 'edtExXSoj', long: /^--(?:extension|max-depth|type|exclude|exec|size|owner|threads)$/ }
}

/** 搜索命令没写搜索路径（或写了相对路径）时返回命令名。 */
function searchesCwd(name: string, args: ShellWord[], stdin: boolean): boolean {
  const tool = /^[ef]?grep$/.test(name) ? 'grep' : name === 'fdfind' ? 'fd' : name
  if (!Object.hasOwn(SEARCH, tool)) return false
  const spec = SEARCH[tool]
  const positional: string[] = []
  let patternGiven = false
  let recursive = false
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text
    if (text === '--') {
      positional.push(...args.slice(i + 1).map((a) => a.text))
      break
    }
    if (text.startsWith('--')) {
      if (/^--(?:dereference-)?recursive$/.test(text)) recursive = true
      if (text === '--files') patternGiven = true
      if (/^--(?:regexp|file)(?:=|$)/.test(text)) patternGiven = true
      if (spec.long.test(text)) i++
    } else if (text.length > 1 && text.startsWith('-')) {
      for (let j = 1; j < text.length; j++) {
        const flag = text[j]
        if (flag === 'r' || flag === 'R') recursive = true
        if (spec.valued.includes(flag)) {
          if (flag === 'e' || flag === 'f') patternGiven = tool !== 'fd'
          if (j === text.length - 1) i++
          break
        }
      }
    } else positional.push(text)
  }
  if (tool === 'grep' && !recursive) return false
  const paths = patternGiven ? positional : positional.slice(1)
  if (paths.length === 0) return tool === 'fd' || !stdin
  return paths.some((p) => !anchored(p))
}

/** 读标准输入、环境变量不算碰文件。 */
const HARMLESS_CODE = /require\(\s*(['"])fs\1\s*\)\s*\.\s*readFileSync\(\s*(?:0|(['"])\/dev\/stdin\2)|\bos\s*\.\s*(?:environ|getenv)\b|\bprocess\s*\.\s*env\b/g
const CWD_CODE = /\b(?:getcwd|cwd|__dirname)\b|\bDir\.pwd\b|(['"`])\.{1,2}\/|(['"`])[\w@-][\w.@/-]*\.(?:sh|js|py|rb|json|jsonl|log|md|txt|ya?ml|toml|conf|cfg|csv|tsv|pid|lock|state|db|out|err)\2|\b(?:open|listdir|scandir|readdirSync|readFileSync|writeFileSync|existsSync|Path)\s*\(\s*(?:\)|(['"])(?![/~$]))/
const FILE_CODE = /\b(?:getattr|globals|importlib)\b|__(?:builtins|dict|class|subclasses|globals)__|\bsys\s*\.\s*(?:path|modules)\b|\bshell\s+script\b|\b(?:open|fs|File|Dir|IO|Path|pathlib|glob|shutil|subprocess|system|popen|child_process|chdir|listdir|scandir|walk|eval|exec\w*|spawn\w*|readFile\w*|writeFile\w*|readdir\w*|exists\w*|__import__|load_module|require_relative|unlink|mkdir|rename|stat)\b|\bos\s*\.|`/
const SAFE_MODULES = new Set('json sys time datetime re math urllib hashlib base64 collections itertools statistics csv os fs http https url util crypto'.split(' '))

/** 内联代码里引入了清单外的模块（可能从当前目录加载）。 */
function unknownImport(code: string): boolean {
  const names = [
    ...[...code.matchAll(/(?:^|[;\n])\s*from\s+([\w.]+)\s+import\b/g)].map((m) => m[1]),
    ...[...code.matchAll(/(?:^|[;\n])\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/g)].flatMap((m) => m[1].split(',')),
    ...[...code.matchAll(/\b(?:require|import)\s*\(?\s*['"]([^'"]*)['"]/g)].map((m) => m[1].replace(/^node:/, ''))
  ]
  return names.some((n) => !SAFE_MODULES.has(n.trim().split('.')[0]))
}

function inlineCodeReason(name: string, code: string): string | undefined {
  const rest = code.replace(HARMLESS_CODE, '')
  if (CWD_CODE.test(rest)) return `${name} 内联代码用了相对路径或当前目录`
  if (/^\s*\$/.test(code) || FILE_CODE.test(rest) || unknownImport(rest)) return `${name} 内联代码判断不了读不读当前目录`
  return undefined
}

interface Context {
  /** 原目录顶层的文件与目录名 */
  entries: ReadonlySet<string>
  /** 脚本里定义的函数 */
  functions: ReadonlySet<string>
  /** 只会是 Flagship CLI 的变量名 */
  cliVars: ReadonlySet<string>
  depth: number
}

const short = (text: string): string => text.slice(0, 60)
const relativeReason = (text: string): string => `用了相对路径（${short(text)}）`

/** 参数全是要读写的文件的命令；值是带值的短选项字母。 */
const FILE_COMMANDS: Record<string, string> = {
  cat: '', tac: '', nl: 'bfhilnsvw', wc: '', head: 'nc', tail: 'nc', less: '', more: '', md5: 's', md5sum: '', shasum: 'a', sha1sum: '', sha256sum: '', cksum: '',
  stat: 'ftc', file: '', strings: 'nt', od: 'AtNj', xxd: 'lscg', sort: 'kt', uniq: 'fsw', cut: 'dfcb', rev: '', paste: 'd', comm: '', join: '12jtoaev', cmp: '',
  diff: 'U', touch: 'td', rm: '', rmdir: '', mkdir: 'm', cp: '', mv: '', ln: '', tee: '', mktemp: 't', chmod: '', chown: ''
}

/** 去掉选项和选项的值，返回剩下的参数。 */
function positionals(args: ShellWord[], valued: string): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const text = (args[i] as ShellWord).text
    if (text === '--') return [...out, ...args.slice(i + 1).map((a) => a.text)]
    if (text.length > 1 && /^[-+]/.test(text)) {
      const at = [...text.slice(1)].findIndex((f) => valued.includes(f))
      if (!text.startsWith('--') && at >= 0 && at === text.length - 2) i++
    } else out.push(text)
  }
  return out
}

/** 相对路径的文件参数。 */
const relativeOperands = (paths: string[]): string[] => paths.filter((p) => p !== '-' && !/^\d+$/.test(p) && !anchored(p)).map(relativeReason)

interface Analysis {
  reasons: string[]
  /** 还要按“像不像相对路径”检查的参数（内联代码、匹配模式、消息正文不算） */
  words: string[]
}

function fileCommandReasons(name: string, args: ShellWord[]): string[] {
  if (!Object.hasOwn(FILE_COMMANDS, name)) return []
  const paths = positionals(args, FILE_COMMANDS[name] as string)
  // 权限写法（`+x` 已当选项去掉）与属主不是文件
  if (name === 'chmod') return relativeOperands(paths.filter((p) => !/^(?:[0-7]{3,4}|[ugoa]*=[rwxXst]*)$/.test(p)))
  return relativeOperands(name === 'chown' ? paths.slice(1) : paths)
}

/** sed / jq 的第一个参数是程序，后面才是文件。 */
function filterReasons(name: 'sed' | 'jq', args: ShellWord[]): Analysis {
  const scriptGiven = args.some((a) => (name === 'sed' ? /^-[a-zA-Z]*[ef]|^--(?:expression|file)/ : /^-f$|^--from-file/).test(a.text))
  // BSD `sed -i ''` 的空后缀
  const paths = positionals(args.filter((a) => a.text !== ''), name === 'sed' ? 'ef' : 'fL')
  // jq 的 --arg 名字 值、--slurpfile 名字 文件
  if (name === 'jq' && args.some((a) => /^--(?:arg|argjson|slurpfile|rawfile)$/.test(a.text))) return { reasons: [], words: args.map((a) => a.text) }
  return { reasons: relativeOperands(scriptGiven ? paths : paths.slice(1)), words: [] }
}

function awkReasons(command: ShellCommand, args: ShellWord[], ctx: Context): Analysis {
  let program: string | undefined
  let i = 0
  const words: string[] = []
  for (; i < args.length; i++) {
    const text = (args[i] as ShellWord).text
    if (/^(?:-f|-i|-l|-E|--file|--include|--load|--exec)/.test(text)) return { reasons: ['awk 运行脚本文件或扩展，判断不了它读不读当前目录'], words: args.map((a) => a.text) }
    if (text === '-e' || text === '--source') program = args[++i]?.text
    else if (/^-[Fv]/.test(text)) words.push(text.length > 2 ? text.slice(2) : (args[++i]?.text ?? ''))
    else if (!text.startsWith('-')) break
  }
  program ??= args[i++]?.text ?? command.heredoc ?? ''
  const use = analyzeAwk(program)
  const reasons = [...relativeOperands(args.slice(i).map((a) => a.text).filter((t) => !/^[A-Za-z_]\w*=/.test(t))), ...use.files.filter((f) => !anchored(f)).map(relativeReason)]
  for (const code of use.commands) reasons.push(...nestedReasons(code, ctx))
  if (use.unknown) reasons.push('awk 里的读写或执行目标判断不了')
  return { reasons, words }
}

/** find 的起始目录、`-exec` 一类后面的命令、写到文件的选项。 */
function findReasons(args: ShellWord[], ctx: Context): Analysis {
  const reasons: string[] = []
  let i = 0
  while (i < args.length && /^-[HLPEXdsx]+$/.test((args[i] as ShellWord).text)) i++
  const first = args[i]?.text
  if (first === undefined || /^[-(!]/.test(first) || !anchored(first)) reasons.push('find 从当前目录查找')
  const words: string[] = []
  for (; i < args.length; i++) {
    const text = (args[i] as ShellWord).text
    if (/^-(?:exec|execdir|ok|okdir)$/.test(text)) {
      let j = i + 1
      while (j < args.length && !/^[;+]$/.test((args[j] as ShellWord).text)) j++
      reasons.push(...commandListReasons([{ words: args.slice(i + 1, j), redirects: [], stdin: false }], ctx))
      i = j
    } else if (/^-(?:fprint0?|fprintf|fls)$/.test(text)) reasons.push(...relativeOperands([args[++i]?.text ?? '']))
    else if (/^-i?(?:name|path|regex|wholename)$/.test(text)) i++
    else words.push(text)
  }
  return { reasons, words }
}

/** grep 一类写出来的搜索路径是相对的。 */
function searchReasons(name: string, args: ShellWord[], stdin: boolean): Analysis {
  return searchesCwd(name, args, stdin) ? { reasons: [`${name} 没写搜索路径（或写了相对路径），从当前目录查找`], words: [] } : { reasons: [], words: [] }
}

/** Flagship 的 CLI 只有 `export --out <相对路径>` 依赖当前目录。 */
function cliReasons(args: ShellWord[]): Analysis {
  const reasons: string[] = []
  const words: string[] = []
  for (let i = 0; i < args.length; i++) {
    const text = (args[i] as ShellWord).text
    if (/^--(?:message|from|key|to|project)$/.test(text)) i++
    else if (/^--out(?:=|$)/.test(text)) {
      const out = text === '--out' ? (args[++i]?.text ?? '') : text.slice('--out='.length)
      if (!anchored(out)) reasons.push(relativeReason(out))
    } else if (!/^--(?:message|from|key|to|project)=/.test(text)) words.push(text)
  }
  return { reasons, words }
}

const CLI_PATH = String.raw`(?:\$HOME|\$\{HOME\}|~)/\.local/bin/flagship`
const CLI_QUERY = String.raw`\$\(\s*command\s+-v\s+flagship(?:\s+2>\s*/dev/null)?(?:\s*\|\|\s*echo\s+"?${CLI_PATH}"?)?\s*\)`
const CLI_VALUE = new RegExp(String.raw`^(?:"(?:${CLI_QUERY}|${CLI_PATH})"|${CLI_QUERY}|${CLI_PATH})(?=$|[\s;&|)])`)

/** 每一处赋值都是 Flagship CLI、且没有别的办法改它的变量。 */
function cliVariables(script: string, commands: readonly ShellCommand[]): Set<string> {
  const ok = new Map<string, boolean>()
  for (const m of script.matchAll(/(?:^|[\s;&|({])([A-Za-z_]\w*)\+?=/g)) {
    const name = m[1] as string
    ok.set(name, (ok.get(name) ?? true) && !m[0].endsWith('+=') && CLI_VALUE.test(script.slice(m.index + m[0].length)))
  }
  for (const { words } of commands) {
    const [head, ...args] = unwrap(words)
    if (!head || !/^(?:read|readarray|mapfile|for|select|printf|getopts|unset|declare|typeset|local|export|readonly)$/.test(head.text)) continue
    for (const a of args) if (ok.has(a.text) && !/^(?:export|readonly|local|declare|typeset)$/.test(head.text)) ok.set(a.text, false)
  }
  for (const m of script.matchAll(/\$\{([A-Za-z_]\w*):?=/g)) ok.set(m[1] as string, false)
  return new Set([...ok].filter(([, v]) => v).map(([k]) => k))
}

function isFlagshipCli(head: string, ctx: Context): boolean {
  const variable = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(head)?.[1]
  if (variable) return ctx.cliVars.has(variable)
  return head === 'flagship' || new RegExp(`^${CLI_PATH}$`).test(head)
}

function interpreterReasons(name: string, command: ShellCommand, args: ShellWord[], ctx: Context): Analysis {
  const shell = SHELLS.has(name)
  const codeFlag = shell ? /^-[a-z]*c$/ : /^(?:-[a-zA-Z]*[ce]|-p|--eval|--print)$/
  const all = args.map((a) => a.text)
  const only = (reason: string): Analysis => ({ reasons: [reason], words: all })
  let code: string | undefined
  let flags: string[] = []
  let rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const text = (args[i] as ShellWord).text
    if (/^(?:--version|--help|-V|-v)$/.test(text) && args.length === 1) return { reasons: [], words: [] }
    if (codeFlag.test(text)) {
      code = args[i + 1]?.text ?? ''
      flags = all.slice(0, i + 1)
      rest = all.slice(i + 2)
      break
    }
    if (text === '-m' && !shell) return only(`${name} -m 运行模块，判断不了读不读当前目录`)
    if (text === '-') {
      flags = all.slice(0, i)
      rest = all.slice(i + 1)
      break
    }
    if (!text.startsWith('-')) return only(`${name} 运行脚本文件 ${short(text)}，判断不了它读不读当前目录`)
    flags.push(text)
  }
  code ??= command.heredoc
  if (code === undefined) return only(`${name} 从标准输入读代码，判断不了`)
  if (shell) return { reasons: ctx.depth < 3 ? nestedReasons(code, ctx) : [`${name} 嵌套太深，判断不了`], words: rest }
  if (name.startsWith('python')) {
    const shadow = flags.some((f) => /^-[a-zA-Z]*I/.test(f)) ? undefined : shadowedModule(code, ctx.entries)
    if (shadow !== undefined) return { reasons: [`python 没带 -I，会从当前目录导入模块（${short(shadow)}）`], words: rest }
    if (safePython(code)) return { reasons: [], words: rest }
  }
  const reason = inlineCodeReason(name, code)
  return { reasons: reason ? [reason] : [], words: rest }
}

/** 脚本里定义的函数名。 */
const functionNames = (script: string): Set<string> =>
  new Set([...script.matchAll(/(?:^|[;{\n])\s*(?:function\s+([\w:.-]+)|([\w:.-]+)\s*\(\s*\))/g)].map((m) => (m[1] ?? m[2]) as string))

/** 一条命令：先按它是什么命令分析，剩下的参数再看像不像相对路径。 */
function analyze(command: ShellCommand, ctx: Context): string[] {
  const assigned = command.words.findIndex((w) => !/^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(w.text))
  const prefix = command.words.slice(0, assigned < 0 ? command.words.length : assigned).map((w) => w.text)
  const redirects = relativeOperands(command.redirects)
  const done = (reasons: string[], words: string[]): string[] => [
    ...reasons,
    ...redirects,
    ...[...prefix, ...words].filter((w) => relativePath(w, ctx.entries)).map(relativeReason)
  ]
  const raw = command.words.map((w) => w.text)
  // `command -v x` 只是查询
  if (raw.some((w, i) => w === 'command' && /^-[vV]$/.test(raw[i + 1] ?? ''))) return done([], [])
  if (raw.includes('env') && raw.some((w) => /^-[a-zA-Z]*S|^--split-string/.test(w))) return ['env -S 拆分字符串执行，判断不了']
  const [head, ...args] = unwrap(command.words)
  if (head === undefined || head.text.endsWith('=') || command.words.at(-1)?.text === '()') return done([], [])
  const reasons: string[] = []
  // 包装命令自己的参数
  const wrapper = raw.slice(prefix.length, command.words.length - args.length - 1)
  if (wrapper.includes('xargs') && wrapper.some((w, i) => /^(?:-a|--arg-file)/.test(w) && !anchored(wrapper[i + 1] ?? ''))) reasons.push('xargs -a 读相对路径的文件')
  const all = args.map((a) => a.text)
  // `for` 后面是变量名和列表，不是程序
  const isList = head.text === 'for' || head.text === 'select'
  const globbed = args.find((a) => a.glob && !anchored(a.text))
  if (globbed && head.text !== '[[') reasons.push(`通配符从当前目录匹配（${short(globbed.text)}）`)
  if (isList || head.text === '[[' || ctx.functions.has(head.text)) return done(reasons, all)
  if (isFlagshipCli(head.text, ctx)) {
    const cli = cliReasons(args)
    return done([...reasons, ...cli.reasons], cli.words)
  }

  const path = head.text.includes('/') || head.text.startsWith('$')
  const name = SYSTEM_DIR.test(head.text) ? head.text.slice(head.text.lastIndexOf('/') + 1) : head.text
  if (name === 'source' || name === '.') {
    reasons.push(`source 了外部脚本 ${short(args[0]?.text ?? '')}，判断不了它读不读当前目录`)
    return done(reasons, all)
  }
  if (!KNOWN_COMMANDS.has(name)) {
    reasons.push(path && !anchored(head.text) ? relativeReason(head.text) : `调用了外部程序 ${short(head.text)}，判断不了它读不读当前目录`)
    return done(reasons, all)
  }

  let result: Analysis = { reasons: [], words: all }
  if (INTERPRETER.test(name)) result = interpreterReasons(name, command, args, ctx)
  else if (/^g?awk$/.test(name)) result = awkReasons(command, args, ctx)
  else if (name === 'find') result = findReasons(args, ctx)
  else if (name === 'sed' || name === 'gsed') result = filterReasons('sed', args)
  else if (name === 'jq') result = filterReasons('jq', args)
  else if (/^(?:[ef]?grep|rg|ag|fd|fdfind)$/.test(name)) {
    result = searchReasons(name, args, command.stdin)
    // 不递归的 grep 也会读写出来的相对路径
    if (name.endsWith('grep')) result.reasons.push(...relativeOperands(positionals(args, 'efmABCdD').slice(args.some((a) => /^-[a-zA-Z]*[ef]|^--(?:regexp|file)/.test(a.text)) ? 0 : 1)))
  } else if (name === 'trap') {
    const code = all.find((a) => !a.startsWith('-')) ?? ''
    result = { reasons: nestedReasons(code, ctx), words: [] }
  } else if (name === 'eval') result = { reasons: ['用了 eval，判断不了'], words: all }
  else if (name === 'tr') result = { reasons: [], words: [] }
  else {
    result.reasons.push(...fileCommandReasons(name, args))
    if (CWD_COMMANDS.includes(name)) result.reasons.push(`运行了 ${name}（默认作用于当前目录）`)
    if (name === 'git' && !GIT_EXPLICIT.test(all.join(' '))) result.reasons.push('直接运行 git')
    if (name === 'pwd') result.reasons.push('读取了当前目录（pwd / $PWD）')
  }
  reasons.push(...result.reasons)

  if (/^(?:ls|du|tree)$/.test(name)) {
    const paths = operands(args)
    if (paths.length === 0 || paths.some((p) => !anchored(p.text))) reasons.push(`${name} 读当前目录（没写绝对路径）`)
  }
  if (name === 'curl' && args.some((a) => /^--remote-name|^-[a-zA-Z]*O/.test(a.text))) reasons.push('curl -O 写到当前目录')
  return done(reasons, result.words)
}

const commandListReasons = (commands: readonly ShellCommand[], ctx: Context): string[] => commands.flatMap((c) => analyze(c, ctx))

/** 代码里再执行的一段 shell（`bash -c`、`trap`、awk 的 `system()`）。 */
function nestedReasons(code: string, ctx: Context): string[] {
  if (ctx.depth >= 3) return ['命令嵌套太深，判断不了']
  const functions = new Set([...ctx.functions, ...functionNames(code)])
  return commandListReasons(parseShellCommands(code), { ...ctx, functions, cliVars: new Set(), depth: ctx.depth + 1 })
}

export function commandReasons(script: string, o: { entries: ReadonlySet<string> }): string[] {
  const commands = parseShellCommands(script)
  return commandListReasons(commands, { entries: o.entries, functions: functionNames(script), cliVars: cliVariables(script, commands), depth: 0 })
}
