import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * 守护（TK-731）：会话状态的集合与名称表只写在 src/shared/sessionState.ts。用类型检查器找出别处的：
 * - 只含会话状态字面量的数组（含 `new Set([...])`，两个及以上）；
 * - 以会话状态为键的表（四个及以上的键都是会话状态且含 dormant）；
 * - 把同一个 SessionStatus 值和两个及以上状态比较的条件（`a === 'x' || a === 'y'`、`a !== 'x' && a !== 'y'`）。
 * 确实需要不同口径的登记在下面并写明原因。
 */
const ROOT = resolve(__dirname, '../..')
const DEFINITION = 'src/shared/sessionState.ts'
const STATUSES = new Set(['busy', 'idle', 'waiting', 'starting', 'dormant', 'offline', 'failed'])

/** 文件 → 允许的处数与理由。 */
const ALLOWED: Record<string, { count: number; why: string }> = {
  'src/shared/routineEvent.ts': { count: 1, why: '旧时间线记录的文案通配符：按当时写过的文字匹配，不是判断会话状态' },
  'src/main/loginFlow.ts': { count: 1, why: '登录成功后要重启的那几种（启动中卡在登录、或已下线）' },
  'src/main/project/triageBridge.ts': { count: 1, why: '刚醒来开始忙：只认从启动中 / 休眠进入 busy' },
  'src/main/session/sessionManager.ts': { count: 3, why: '状态轮询与日志降噪：忙闲互转不记、失败 / 休眠的不再按进程表改状态、哪些变化算例行' },
  'src/main/controller/injection.ts': { count: 2, why: '等唤醒完成：休眠、启动中、刚唤醒还显示离线都算还在路上' },
  'src/main/controller/hibernate.ts': { count: 2, why: '预唤醒：刚唤醒的会话启动阶段不打断空闲计时；只对休眠 / 启动中的做预唤醒处理' }
}

const literalStatus = (n: ts.Expression): boolean => ts.isStringLiteral(n) && STATUSES.has(n.text)

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name)
    if (d.isDirectory()) return sourceFiles(path)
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
  /** 声明类型正好是 SessionStatus（按声明而不是按收窄后的类型判断）。 */
  const isSessionStatus = (node: ts.Expression): boolean => {
    const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node)
    if (!symbol) return false
    const type = checker.getNonNullableType(checker.getTypeOfSymbol(symbol))
    if (!type.isUnion() || type.types.length !== STATUSES.size) return false
    return type.types.every((t) => t.isStringLiteral() && STATUSES.has(t.value))
  }
  /** `x === '状态'` / `x !== '状态'` 里被比较的那一侧。 */
  const compared = (n: ts.Expression): ts.Expression | undefined => {
    const e = ts.isParenthesizedExpression(n) ? n.expression : n
    if (!ts.isBinaryExpression(e)) return undefined
    const op = e.operatorToken.kind
    if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return undefined
    return literalStatus(e.right) && isSessionStatus(e.left) ? e.left : undefined
  }
  const LOGICAL = new Set([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken])
  const isChain = (n: ts.Node): n is ts.BinaryExpression => ts.isBinaryExpression(n) && LOGICAL.has(n.operatorToken.kind)
  const operands = (n: ts.Expression, op: ts.SyntaxKind): ts.Expression[] => {
    const e = ts.isParenthesizedExpression(n) ? n.expression : n
    return ts.isBinaryExpression(e) && e.operatorToken.kind === op ? [...operands(e.left, op), ...operands(e.right, op)] : [e]
  }

  const out = new Map<string, number[]>()
  for (const sf of program.getSourceFiles()) {
    const file = relative(ROOT, sf.fileName)
    if (!files.includes(sf.fileName) || file === DEFINITION) continue
    const report = (node: ts.Node): void => void out.set(file, [...(out.get(file) ?? []), sf.getLineAndCharacterOfPosition(node.getStart()).line + 1])
    const visit = (node: ts.Node): void => {
      if (ts.isArrayLiteralExpression(node) && node.elements.length >= 2 && node.elements.every(literalStatus)) report(node)
      if (ts.isObjectLiteralExpression(node)) {
        const keys = node.properties.flatMap((p) => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? [p.name.text] : []))
        if (keys.length >= 4 && keys.includes('dormant') && keys.every((k) => STATUSES.has(k))) report(node)
      }
      if (isChain(node) && !(isChain(node.parent) && node.parent.operatorToken.kind === node.operatorToken.kind)) {
        const seen = new Map<string, number>()
        for (const part of operands(node, node.operatorToken.kind)) {
          const target = compared(part)?.getText()
          if (target !== undefined) seen.set(target, (seen.get(target) ?? 0) + 1)
        }
        if ([...seen.values()].some((n) => n >= 2)) report(node)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return out
}

describe('会话状态只有一份定义', () => {
  it('检查器认得出各种写法', () => {
    const sample = join(ROOT, 'src/shared/__guard_sample__.ts')
    const code = `import type { SessionStatus } from './types'
export const a = new Set(['busy', 'idle'])
export const b = { busy: 1, idle: 2, offline: 3, dormant: 4 }
export const c = (s: SessionStatus) => s === 'busy' || s === 'waiting'
export const d = (x: { status: SessionStatus }, y: boolean) => y && x.status !== 'offline' && x.status !== 'failed'
export const e = (s: SessionStatus) => s === 'busy'
export const f = (s: 'idle' | 'failed' | 'done') => s === 'idle' || s === 'failed'
`
    const base = ts.createCompilerHost({})
    const host: ts.CompilerHost = {
      ...base,
      fileExists: (p) => p === sample || base.fileExists(p),
      getSourceFile: (p, v, ...rest) => (p === sample ? ts.createSourceFile(p, code, v, true) : base.getSourceFile(p, v, ...rest))
    }
    expect(violations([sample], host).get('src/shared/__guard_sample__.ts')).toEqual([2, 3, 4, 5])
  })

  it('定义之外没有状态集合或名称表', () => {
    const found = violations(sourceFiles(join(ROOT, 'src')))
    const unexpected = [...found].filter(([file, lines]) => lines.length !== ALLOWED[file]?.count).map(([file, lines]) => `${file}:${lines.join(',')}`)
    const stale = Object.keys(ALLOWED).filter((file) => !found.has(file))
    // 新出现的：改用 shared/sessionState.ts（没有合适的判断就加在那里）；确实是另一种口径的才登记到 ALLOWED
    expect({ unexpected, stale }).toEqual({ unexpected: [], stale: [] })
  }, 120_000)
})
