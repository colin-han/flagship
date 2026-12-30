/**
 * 逐条命令判断监视脚本读不读当前目录（TK-672）：不带路径的列目录 / 搜索、通配符、解释器内联代码、自定义程序。
 * 宁可错留不可错迁：看不出来的一律算作依赖。
 */
import { parseShellCommands, type ShellCommand, type ShellWord } from './shellCommands'

/** 绝对路径、`~`、变量开头的写法不随当前目录变。 */
const anchored = (text: string): boolean => /^[/~$]/.test(text) || text.includes('://')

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
    if (name === 'timeout') i++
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
const FILE_CODE = /\b(?:open|fs|File|Dir|IO|Path|pathlib|glob|shutil|subprocess|system|popen|child_process|chdir|listdir|scandir|walk|eval|exec\w*|spawn\w*|readFile\w*|writeFile\w*|readdir\w*|exists\w*|__import__|load_module|require_relative|unlink|mkdir|rename|stat)\b|\bos\s*\.|`/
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

function interpreterReasons(name: string, command: ShellCommand, args: ShellWord[], depth: number): string[] {
  const shell = SHELLS.has(name)
  const codeFlag = shell ? /^-[a-z]*c$/ : /^(?:-[a-zA-Z]*[ce]|-p|--eval|--print)$/
  let code: string | undefined
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text
    if (/^(?:--version|--help|-V|-v)$/.test(text) && args.length === 1) return []
    if (codeFlag.test(text)) {
      code = args[i + 1]?.text ?? ''
      break
    }
    if (text === '-m' && !shell) return [`${name} -m 运行模块，判断不了读不读当前目录`]
    if (text === '-') break
    if (!text.startsWith('-')) return [`${name} 运行脚本文件 ${text.slice(0, 60)}，判断不了它读不读当前目录`]
  }
  code ??= command.heredoc
  if (code === undefined) return [`${name} 从标准输入读代码，判断不了`]
  if (shell) return depth < 3 ? commandReasons(code, depth + 1) : [`${name} 嵌套太深，判断不了`]
  const reason = inlineCodeReason(name, code)
  return reason ? [reason] : []
}

/** 脚本里定义的函数名。 */
const functionNames = (script: string): Set<string> =>
  new Set([...script.matchAll(/(?:^|[;{\n])\s*(?:function\s+([\w:.-]+)|([\w:.-]+)\s*\(\s*\))/g)].map((m) => m[1] ?? m[2]))

export function commandReasons(script: string, depth = 0): string[] {
  const reasons: string[] = []
  const functions = functionNames(script)
  for (const command of parseShellCommands(script)) {
    const [head, ...args] = unwrap(command.words)
    if (head === undefined || head.text.endsWith('=') || command.words.at(-1)?.text === '()') continue
    // `for` 后面是变量名和列表，不是程序
    const isList = head.text === 'for' || head.text === 'select'
    const globbed = args.find((a) => a.glob && !anchored(a.text))
    if (globbed && head.text !== '[[') reasons.push(`通配符从当前目录匹配（${globbed.text.slice(0, 60)}）`)
    if (isList || head.text === '[[' || functions.has(head.text)) continue

    const path = head.text.includes('/') || head.text.startsWith('$')
    const name = SYSTEM_DIR.test(head.text) ? head.text.slice(head.text.lastIndexOf('/') + 1) : head.text
    if (name === 'source' || name === '.') {
      reasons.push(`source 了外部脚本 ${(args[0]?.text ?? '').slice(0, 60)}，判断不了它读不读当前目录`)
      continue
    }
    if (!KNOWN_COMMANDS.has(name)) {
      // 相对路径的程序由相对路径规则报告
      if (path && !anchored(head.text)) reasons.push(`用了相对路径（${head.text.slice(0, 60)}）`)
      else reasons.push(`调用了外部程序 ${head.text.slice(0, 60)}，判断不了它读不读当前目录`)
      continue
    }
    if (INTERPRETER.test(name)) reasons.push(...interpreterReasons(name, command, args, depth))
    if (/^(?:ls|du|tree)$/.test(name)) {
      const paths = operands(args)
      if (paths.length === 0 || paths.some((p) => !anchored(p.text))) reasons.push(`${name} 读当前目录（没写绝对路径）`)
    }
    if (searchesCwd(name, args, command.stdin)) reasons.push(`${name} 没写搜索路径（或写了相对路径），从当前目录查找`)
    if (name === 'curl' && args.some((a) => /^--remote-name|^-[a-zA-Z]*O/.test(a.text))) reasons.push('curl -O 写到当前目录')
  }
  return reasons
}
