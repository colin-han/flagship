import { posix } from 'node:path'
import type { PathResolution } from '../../shared/pathInput'

/**
 * 解析用户在路径输入框里写的内容（TK-595）：~、$NAME、${NAME}、终端里复制来的反斜杠转义与整段引号。
 * 只做文本替换，不启动 shell；报错里不带任何环境变量的值。
 */
export interface PathInputContext {
  env: Readonly<Record<string, string | undefined>>
  home: string
  /** 磁盘上是否有这个路径 */
  exists(path: string): boolean
}

class PathInputError extends Error {}

const NAME_AT = /^[A-Za-z_]\w*/

function lookup(env: PathInputContext['env'], name: string): string {
  const v = Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined
  if (!v) throw new PathInputError(`环境变量 ${name} 未定义或为空`)
  return v
}

function expand(text: string, ctx: PathInputContext): string {
  let s = text
  let quote: '"' | "'" | undefined
  if (s[0] === '"' || s[0] === "'") {
    if (s.length < 2 || s[s.length - 1] !== s[0]) throw new PathInputError('引号没有配对：引号要包住整个路径')
    quote = s[0]
    s = s.slice(1, -1)
  }
  if (quote === "'") return s

  let out = ''
  let i = 0
  if (s[0] === '~') {
    if (s.length > 1 && s[1] !== '/') throw new PathInputError('不支持 ~其他用户 的写法，请写完整路径')
    out = ctx.home
    i = 1
  }
  while (i < s.length) {
    const c = s[i]
    if (c === '\\') {
      const next = s[i + 1]
      // 双引号里反斜杠只转义这几个字符，与 shell 一致
      if (next !== undefined && (!quote || '$"\\`'.includes(next))) {
        out += next
        i += 2
        continue
      }
    } else if (c === '`' || (c === '$' && s[i + 1] === '(')) {
      throw new PathInputError('不支持命令替换（$(…) 或反引号）')
    } else if (c === '$') {
      if (s[i + 1] === '{') {
        const m = /^\$\{([A-Za-z_]\w*)\}/.exec(s.slice(i))
        if (!m) throw new PathInputError('环境变量只支持 $NAME 和 ${NAME} 两种写法')
        out += lookup(ctx.env, m[1])
        i += m[0].length
        continue
      }
      const name = NAME_AT.exec(s.slice(i + 1))?.[0]
      if (name) {
        out += lookup(ctx.env, name)
        i += 1 + name.length
        continue
      }
    } else if (!quote && (c === '*' || c === '?')) {
      throw new PathInputError('不支持通配符，请写出完整的目录名')
    }
    out += c
    i++
  }
  return out
}

export function resolvePathInput(input: string, ctx: PathInputContext): PathResolution {
  // 目录名里本来就带 $、\ 等字符：按原文使用
  if (posix.isAbsolute(input) && ctx.exists(input)) return { ok: true, path: input }
  const text = input.trim()
  if (text === '') return { ok: false, error: '请填写路径' }
  try {
    const expanded = expand(text, ctx)
    if (!posix.isAbsolute(expanded)) return { ok: false, error: '需要绝对路径（以 /、~ 或值为绝对路径的环境变量开头）' }
    const normalized = posix.normalize(expanded)
    return { ok: true, path: normalized.length > 1 ? normalized.replace(/\/$/, '') : normalized }
  } catch (e) {
    if (e instanceof PathInputError) return { ok: false, error: e.message }
    throw e
  }
}
