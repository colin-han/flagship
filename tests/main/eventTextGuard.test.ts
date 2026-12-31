import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * 守护（TK-730）：时间线事件靠 `action` 识别（src/shared/eventAction.ts），不靠匹配 `text`。
 * 用类型检查器找出对 `FlagshipEvent.text` 的匹配：`text` 作为字符串匹配方法的对象或正则的参数、参与相等比较、
 * 或先存进变量（之后匹配就看不出来了）。兜底文件之外出现就失败；确实不是「识别发生了什么」的登记在下面。
 */
const ROOT = resolve(__dirname, '../..')
const FALLBACK = 'src/shared/eventAction.ts'

/** 文件 → 允许的处数与理由。 */
const ALLOWED: Record<string, { count: number; why: string }> = {
  'src/main/research/researchService.ts': { count: 1, why: '按正文里的调研标记防止重复发送（同一标记也查讨论和任务留言），不是识别事件' },
  'src/main/store/timeline/records.ts': { count: 1, why: '把事件拆成记录存库（原样搬运）' },
  'src/renderer/messageMenu.ts': { count: 1, why: '取正文里提到的 TK-n / D-n 做右键菜单，是内容引用' },
  'src/renderer/timelineGroups.ts': { count: 2, why: '都是取用于显示的文字：认不出类别时的错误摘要首行、重复通知按可见标题折叠' }
}

const MATCHERS = new Set(['includes', 'startsWith', 'endsWith', 'match', 'matchAll', 'search', 'indexOf', 'lastIndexOf', 'split', 'localeCompare'])
const PASS_THROUGH = new Set(['trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'slice'])
const EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken])

/** 这个 `x.text` 表达式是否被拿去匹配。 */
function matched(node: ts.Expression): boolean {
  const p = node.parent
  if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p)) return matched(p)
  if (ts.isPropertyAccessExpression(p) && p.expression === node) {
    if (MATCHERS.has(p.name.text)) return true
    return PASS_THROUGH.has(p.name.text) && ts.isCallExpression(p.parent) && matched(p.parent)
  }
  if (ts.isCallExpression(p) && p.arguments.includes(node)) {
    const callee = p.expression
    return ts.isPropertyAccessExpression(callee) && (callee.name.text === 'test' || callee.name.text === 'exec')
  }
  if (ts.isBinaryExpression(p)) return EQUALITY.has(p.operatorToken.kind)
  if (ts.isSwitchStatement(p)) return p.expression === node
  return ts.isVariableDeclaration(p) && p.initializer === node
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name)
    if (d.isDirectory()) return d.name === 'node_modules' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(d.name) ? [path] : []
  })
}

function violations(files: readonly string[], host?: ts.CompilerHost): Map<string, number[]> {
  const program = ts.createProgram(
    [...files],
    { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX, strict: true, noEmit: true, types: [], baseUrl: ROOT, paths: { '@shared/*': ['src/shared/*'] } },
    host
  )
  const checker = program.getTypeChecker()
  const isEventText = (symbol: ts.Symbol | undefined): boolean =>
    symbol?.declarations?.some((d) => ts.isPropertySignature(d) && ts.isInterfaceDeclaration(d.parent) && d.parent.name.text === 'FlagshipEvent' && d.name.getText() === 'text') === true
  const out = new Map<string, number[]>()
  for (const sf of program.getSourceFiles()) {
    const file = relative(ROOT, sf.fileName)
    if (!files.includes(sf.fileName) || file === FALLBACK) continue
    const report = (node: ts.Node): void => void out.set(file, [...(out.get(file) ?? []), sf.getLineAndCharacterOfPosition(node.getStart()).line + 1])
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'text' && isEventText(checker.getSymbolAtLocation(node.name)) && matched(node)) report(node)
      // 解构出来的 text：同样看不出之后拿它做什么
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && (node.propertyName ?? node.name).getText() === 'text') {
        if (isEventText(checker.getTypeAtLocation(node.parent).getProperty('text'))) report(node)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return out
}

describe('时间线事件不靠匹配文字识别', () => {
  it('检查器认得出各种写法', () => {
    const sample = join(ROOT, 'src/shared/__guard_sample__.ts')
    const code = `import type { FlagshipEvent } from './types'
export function f(e: FlagshipEvent, re: RegExp) {
  e.text.includes('a')
  e.text.trim().startsWith('a')
  re.test(e.text)
  if (e.text === 'a') return
  const t = e.text
  const { text } = e
  return [t, text, e.text.length, e.text]
}
`
    const base = ts.createCompilerHost({})
    const host: ts.CompilerHost = {
      ...base,
      fileExists: (f) => f === sample || base.fileExists(f),
      getSourceFile: (f, v, ...rest) => (f === sample ? ts.createSourceFile(f, code, v, true) : base.getSourceFile(f, v, ...rest))
    }
    expect(violations([sample], host).get('src/shared/__guard_sample__.ts')).toEqual([3, 4, 5, 6, 7, 8])
  })

  it('兜底文件之外没有匹配事件文字的代码', () => {
    const files = [...sourceFiles(join(ROOT, 'src')), ...sourceFiles(join(ROOT, 'packages'))].filter((f) => !f.includes('/tests/'))
    const found = violations(files)
    const unexpected = [...found].filter(([file, lines]) => lines.length !== ALLOWED[file]?.count).map(([file, lines]) => `${file}:${lines.join(',')}`)
    const stale = Object.keys(ALLOWED).filter((file) => !found.has(file))
    // 新出现的：改读 eventAction(e)（新类型加进 eventAction.ts，写事件处填 action）；确实不是识别事件的才登记到 ALLOWED
    expect({ unexpected, stale }).toEqual({ unexpected: [], stale: [] })
  }, 120_000)
})
