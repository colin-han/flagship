/**
 * 把 bash 脚本粗略拆成一条条简单命令（TK-672）：只为判断监视脚本读不读当前目录，不求完整实现 shell 语法。
 * 认引号、注释、管道、重定向、heredoc、`$(…)` / 反引号 / `<(…)`、`[[ … ]]`、`(( … ))`、case 模式。
 */

export interface ShellWord {
  /** 去掉引号后的内容；变量保留 `$…` 原样 */
  text: string
  /** 含没被引号保护的通配符 */
  glob: boolean
}

export interface ShellCommand {
  words: ShellWord[]
  /** 重定向到 / 来自的文件 */
  redirects: string[]
  /** 标准输入来自管道或 `<` */
  stdin: boolean
  /** heredoc 正文 */
  heredoc?: string
}

interface PendingHeredoc {
  command: ShellCommand
  delimiter: string
  quoted: boolean
  dash: boolean
}

export function parseShellCommands(script: string): ShellCommand[] {
  const out: ShellCommand[] = []
  new Parser(script.replace(/\\\n/g, ''), out).run(false)
  return out
}

class Parser {
  private i = 0
  private command: ShellCommand = { words: [], redirects: [], stdin: false }
  private readonly heredocs: PendingHeredoc[] = []
  private caseDepth = 0
  private inPattern = false

  constructor(
    private readonly s: string,
    private readonly out: ShellCommand[]
  ) {}

  /** 解析到结尾；`nested` 时解析到配对的 `)` 为止。返回停下的位置。 */
  run(nested: boolean): number {
    let depth = 0
    while (this.i < this.s.length) {
      const c = this.s[this.i]
      const next = this.s[this.i + 1]
      const inTest = this.command.words[0]?.text === '[[' && !this.command.words.some((w) => w.text === ']]')
      if (c === ' ' || c === '\t' || c === '\r') this.i++
      else if (c === '\n') {
        this.i++
        this.readHeredocs()
        // 行尾是 `|` 时管道延续到下一行
        if (this.command.words.length > 0) this.end()
      } else if (c === '#') {
        const eol = this.s.indexOf('\n', this.i)
        this.i = eol < 0 ? this.s.length : eol
      } else if (inTest && '&|()<>'.includes(c)) this.i++
      else if (c === ';') {
        this.end()
        if (next === ';' && this.caseDepth > 0) this.inPattern = true
        this.i += next === ';' ? 2 : 1
      } else if (c === '&' && next !== '>') {
        this.end()
        this.i += next === '&' ? 2 : 1
      } else if (c === '|') {
        if (this.inPattern) this.i++
        else {
          this.end()
          if (next !== '|') this.command.stdin = true
          this.i += next === '|' || next === '&' ? 2 : 1
        }
      } else if (c === '(') {
        if (next === '(' && !this.inPattern) this.skipBalanced()
        else if (this.command.words.at(-1)?.text.endsWith('=') && this.s[this.i - 1] === '=') this.array()
        else {
          if (!this.inPattern) {
            depth++
            // `name()` 是函数定义
            if (this.command.words.length === 1 && /^\s*\)/.test(this.s.slice(this.i + 1))) this.command.words.push({ text: '()', glob: false })
            this.end()
          }
          this.i++
        }
      } else if (c === ')') {
        this.i++
        if (this.inPattern) {
          this.inPattern = false
          this.command = { words: [], redirects: [], stdin: false }
        } else {
          this.end()
          if (depth > 0) depth--
          else if (nested) return this.i
        }
      } else if (c === '<' || c === '>' || (c === '&' && next === '>')) this.redirect()
      else this.addWord(this.word())
    }
    this.end()
    return this.i
  }

  /** `name=(…)`：元素记成一条 `for` 命令，只用来看通配符。 */
  private array(): void {
    const words: ShellWord[] = [{ text: 'for', glob: false }]
    this.i++
    while (this.i < this.s.length && this.s[this.i] !== ')') {
      if (/[\s;|&<>(]/.test(this.s[this.i])) this.i++
      else words.push(this.word())
    }
    this.i++
    this.out.push({ words, redirects: [], stdin: false })
  }

  private addWord(word: ShellWord): void {
    // `2>file` 里的文件描述符不是参数
    if (/^\d+$/.test(word.text) && /[<>]/.test(this.s[this.i] ?? '')) return
    if (this.inPattern) {
      if (word.text === 'esac') {
        this.inPattern = false
        this.caseDepth--
      }
      return
    }
    this.command.words.push(word)
    const words = this.command.words
    if (words.length === 3 && words[0].text === 'case' && word.text === 'in') {
      this.end()
      this.caseDepth++
      this.inPattern = true
    } else if (words.length === 1 && word.text === 'esac' && this.caseDepth > 0) this.caseDepth--
  }

  private end(): void {
    if (this.command.words.length > 0 || this.command.redirects.length > 0) this.out.push(this.command)
    else if (!this.command.heredoc) return
    this.command = { words: [], redirects: [], stdin: false }
  }

  private redirect(): void {
    const op = /^(?:<<<|<<-|<<|<\(|>\(|&>>|&>|>>|>&|<&|<>|>\||<|>)/.exec(this.s.slice(this.i))?.[0] ?? this.s[this.i]
    this.i += op.length
    if (op === '<(' || op === '>(') {
      this.substitution()
      this.command.words.push({ text: '$<', glob: false })
      return
    }
    while (this.s[this.i] === ' ' || this.s[this.i] === '\t') this.i++
    const start = this.i
    const target = this.word()
    if (op === '<<' || op === '<<-') {
      const quoted = /['"\\]/.test(this.s.slice(start, this.i))
      this.command.stdin = true
      this.heredocs.push({ command: this.command, delimiter: target.text, quoted, dash: op === '<<-' })
    } else {
      if (op === '<' || op === '<<<') this.command.stdin = true
      // `<<<` 后面是内容，`>&2` 后面是文件描述符
      if (op !== '<<<' && target.text !== '' && !/^(?:\d+|-)$/.test(target.text)) this.command.redirects.push(target.text)
    }
  }

  private readHeredocs(): void {
    for (const h of this.heredocs.splice(0)) {
      const body: string[] = []
      while (this.i < this.s.length) {
        const eol = this.s.indexOf('\n', this.i)
        const line = this.s.slice(this.i, eol < 0 ? this.s.length : eol)
        this.i = eol < 0 ? this.s.length : eol + 1
        if ((h.dash ? line.replace(/^\t+/, '') : line) === h.delimiter) break
        body.push(line)
      }
      h.command.heredoc = body.join('\n')
      // 不带引号的 heredoc 里 `$(…)` 照样执行
      if (!h.quoted) {
        this.nested(h.command.heredoc)
      }
    }
  }

  /** 一段文本里的 `$(…)` 照样执行 */
  private nested(text: string): void {
    for (const m of text.matchAll(/\$\((?!\()/g)) new Parser(text.slice(m.index + 2), this.out).run(true)
  }

  /** 当前位置在 `$(` / `<(` 之后：解析里面的命令并跳到配对的 `)` 之后。 */
  private substitution(): void {
    const inner = new Parser(this.s.slice(this.i), this.out)
    this.i += inner.run(true)
  }

  /** 跳过从当前位置开始的一对括号 / 花括号（含嵌套）。 */
  private skipBalanced(): void {
    const open = this.s[this.i]
    const close = open === '(' ? ')' : '}'
    let depth = 0
    while (this.i < this.s.length) {
      const c = this.s[this.i++]
      if (c === open) depth++
      else if (c === close && --depth === 0) return
    }
  }

  /** `$…`：返回原样文本，里面的命令替换另行解析。 */
  private dollar(): string {
    const start = this.i
    this.i++
    const c = this.s[this.i]
    if (c === '(') {
      if (this.s[this.i + 1] === '(') {
        this.skipBalanced()
        this.nested(this.s.slice(start + 2, this.i))
      } else {
        this.i++
        this.substitution()
        return '$()'
      }
    } else if (c === '{') {
      this.skipBalanced()
      this.nested(this.s.slice(start + 1, this.i))
    }
    else {
      const name = /^(?:[A-Za-z_]\w*|[\d?*@#!$-])/.exec(this.s.slice(this.i))?.[0] ?? ''
      this.i += name.length
    }
    return this.s.slice(start, this.i)
  }

  private backtick(): string {
    const close = this.s.indexOf('`', this.i + 1)
    const end = close < 0 ? this.s.length : close
    new Parser(this.s.slice(this.i + 1, end), this.out).run(false)
    this.i = end + 1
    return '$()'
  }

  private word(): ShellWord {
    let text = ''
    let bare = ''
    while (this.i < this.s.length) {
      const c = this.s[this.i]
      if (/[\s;|&<>()]/.test(c)) break
      if (c === "'") {
        const close = this.s.indexOf("'", this.i + 1)
        const end = close < 0 ? this.s.length : close
        text += this.s.slice(this.i + 1, end)
        this.i = end + 1
      } else if (c === '"') {
        this.i++
        while (this.i < this.s.length && this.s[this.i] !== '"') {
          if (this.s[this.i] === '\\' && /["\\$`]/.test(this.s[this.i + 1] ?? '')) {
            text += this.s[this.i + 1]
            this.i += 2
          } else if (this.s[this.i] === '$') text += this.dollar()
          else if (this.s[this.i] === '`') text += this.backtick()
          else text += this.s[this.i++]
        }
        this.i++
      } else if (c === '\\') {
        text += this.s[this.i + 1] ?? ''
        this.i += 2
      } else if (c === '$') text += this.dollar()
      else if (c === '`') text += this.backtick()
      else {
        text += c
        bare += c
        this.i++
      }
    }
    return { text, glob: /[*?]|\[[^\]]+\]/.test(bare) }
  }
}
