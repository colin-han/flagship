/**
 * awk 程序读不读当前目录（TK-674）：只看 `system()`、`getline`、输出重定向与管道。
 * 目标是字符串常量的照着判断；看不出来的（变量、拼接）一律按判断不了处理。
 */

type Kind = 'str' | 'ident' | 'punct' | 'newline' | 'other'
interface Token {
  kind: Kind
  text: string
}

export interface AwkUse {
  /** 会读写的文件名（字符串常量） */
  files: string[]
  /** 会交给 shell 执行的命令（字符串常量） */
  commands: string[]
  /** 有看不出目标的读写或执行 */
  unknown: boolean
}

const PUNCT = /^(?:>>|>=|<=|==|!=|!~|&&|\|\||\+\+|--|\+=|-=|\*=|\/=|%=|\^=|[{}()[\];,<>|=!~?:+\-*/%^$@])/

function tokenize(program: string): Token[] {
  const out: Token[] = []
  let i = 0
  /** `/` 在这个位置是正则开头，还是除号 */
  const regexHere = (): boolean => {
    const prev = out.at(-1)
    if (!prev || prev.kind === 'newline') return true
    if (prev.kind === 'ident') return /^(?:print|printf|return|case)$/.test(prev.text)
    return prev.kind === 'punct' && !/^[)\]$]$|^(?:\+\+|--)$/.test(prev.text)
  }
  while (i < program.length) {
    const c = program[i] as string
    if (c === '#') {
      while (i < program.length && program[i] !== '\n') i++
    } else if (c === '\n') {
      // 这些符号后面换行，语句还没完
      if (!/^(?:,|&&|\|\||\{|\(|\?|:)$/.test(out.at(-1)?.text ?? '')) out.push({ kind: 'newline', text: c })
      i++
    } else if (/\s|\\/.test(c)) i++
    else if (c === '"' || (c === '/' && regexHere())) {
      let j = i + 1
      let inClass = false
      while (j < program.length && program[j] !== '\n') {
        if (program[j] === '\\') j++
        else if (c === '/' && program[j] === '[') inClass = true
        else if (c === '/' && program[j] === ']') inClass = false
        else if (program[j] === c && !inClass) break
        j++
      }
      out.push({ kind: c === '"' ? 'str' : 'other', text: program.slice(i + 1, j) })
      i = j + 1
    } else {
      const word = /^[A-Za-z_]\w*|^\d+(?:\.\d+)?/.exec(program.slice(i))?.[0]
      if (word) {
        out.push({ kind: /^\d/.test(word) ? 'other' : 'ident', text: word })
        i += word.length
      } else {
        const punct = PUNCT.exec(program.slice(i))?.[0] ?? c
        out.push({ kind: 'punct', text: punct })
        i += punct.length
      }
    }
  }
  return out
}

/** 语句到这里结束（或这一层括号闭合）。 */
const boundary = (t: Token | undefined): boolean => !t || t.kind === 'newline' || /^[;}){]$/.test(t.text)

export function analyzeAwk(program: string): AwkUse {
  const tokens = tokenize(program)
  const use: AwkUse = { files: [], commands: [], unknown: false }
  const take = (list: string[], at: number, ends: (t: Token | undefined) => boolean = boundary): void => {
    const t = tokens[at]
    if (t?.kind === 'str' && ends(tokens[at + 1])) list.push(t.text)
    else use.unknown = true
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token
    // `@include`、`@load`、间接调用
    if (t.text === '@' && t.kind === 'punct') use.unknown = true
    if (t.kind !== 'ident') continue
    if (t.text === 'system') take(use.commands, i + 2, (n) => n?.text === ')')
    else if (t.text === 'getline') {
      if (tokens[i - 1]?.text === '|') {
        const before = tokens[i - 3]
        if (tokens[i - 2]?.kind === 'str' && (!before || before.kind === 'newline' || /^[;{}(]$/.test(before.text))) use.commands.push((tokens[i - 2] as Token).text)
        else use.unknown = true
      }
      // 跳过接收结果的变量：`l`、`a[i]`、`$0`
      let j = i + 1
      if (tokens[j]?.text === '$') j += 2
      else if (tokens[j]?.kind === 'ident') j++
      if (tokens[j]?.text === '[') {
        while (j < tokens.length && tokens[j]?.text !== ']') j++
        j++
      }
      if (tokens[j]?.text === '<') take(use.files, j + 1)
    } else if (t.text === 'print' || t.text === 'printf') {
      let depth = 0
      for (let j = i + 1; j < tokens.length; j++) {
        const n = tokens[j] as Token
        if (n.text === '(' || n.text === '[') depth++
        else if (n.text === ')' || n.text === ']') {
          if (depth === 0) break
          depth--
        } else if (depth === 0 && boundary(n)) break
        else if (depth === 0 && (n.text === '>' || n.text === '>>')) {
          take(use.files, j + 1)
          break
        } else if (depth === 0 && n.text === '|') {
          take(use.commands, j + 1)
          break
        }
      }
    }
  }
  return use
}
