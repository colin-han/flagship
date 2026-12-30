/**
 * 能确认不碰当前目录的 Python 内联代码（TK-674）：只导入清单里的标准库，没有任何打开文件、执行命令、动态取名的写法。
 * 有一项拿不准就返回 false，交给原来的规则判断。
 */

const SAFE_IMPORTS = new Set(['json', 're', 'sys', 'time', 'datetime', 'math', 'collections', 'itertools', 'hashlib', 'base64', 'statistics'])
const UNSAFE_NAMES = /\b(?:open|subprocess|os|pathlib|exec|eval|compile|globals|locals|vars|getattr|setattr|builtins|modules|path|fileinput|io|codecs|breakpoint|help|__\w+__)\b/

/** 去掉注释和字符串内容；f-string 花括号里的表达式是代码，留下。 */
function codeOnly(code: string): string {
  return code.replace(/#[^\n]*|([A-Za-z]{0,2})("""|'''|"|')((?:\\[\s\S]|(?!\2)[^\\])*)\2/g, (_all, prefix: string | undefined, _quote, body: string | undefined) => {
    if (body === undefined) return ''
    const inner = /f/i.test(prefix ?? '') ? [...body.replace(/\{\{|\}\}/g, '').matchAll(/\{([^}]*)/g)].map((m) => ` ${m[1]} `).join('') : ''
    return `""${inner}`
  })
}

/** 代码导入的模块；写法认不出来返回 undefined。 */
function imports(code: string): string[] | undefined {
  const names: string[] = []
  for (const statement of code.split(/[\n;:]/)) {
    const s = statement.trim()
    if (!/\bimport\b/.test(s)) continue
    const from = /^from\s+([\w.]+)\s+import\s+[\w\s,()*]+$/.exec(s)
    const plain = /^import\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)$/.exec(s)
    if (from) names.push(from[1] as string)
    else if (plain) names.push(...(plain[1] as string).split(',').map((n) => n.trim().split(/\s/)[0] as string))
    else return undefined
  }
  return names.map((n) => n.split('.')[0] as string)
}

export function safePython(code: string): boolean {
  const bare = codeOnly(code)
  // Python 没有 `$`：出现就是 shell 变量拼进了代码
  if (bare.includes('$')) return false
  const names = imports(bare)
  if (!names || !names.every((n) => SAFE_IMPORTS.has(n))) return false
  return !UNSAFE_NAMES.test(bare.replace(/^\s*(?:from|import)\s.*$/gm, ''))
}

/**
 * 不带 `-I` 时当前目录在模块搜索路径里：原目录有同名模块（或任何 `.py`，标准库还会间接导入别的）就依赖它。
 */
export function shadowedModule(code: string, entries: ReadonlySet<string>): string | undefined {
  const names = new Set(imports(codeOnly(code)) ?? [])
  if (names.size === 0) return undefined
  return [...entries].find((e) => names.has(e) || /\.(?:py|pyc|so)$/.test(e) || e === '__pycache__')
}
