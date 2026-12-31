import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * 守护（TK-732）：任务状态的分类和名称只写在 packages/board-core/src/taskStatus.ts，改状态只走
 * src/main/store/taskStatus.ts 的 setTaskStatus。用类型检查器找出别处的：
 * - 只含任务状态字面量的数组（含 `new Set([...])`，两个及以上）；
 * - 以任务状态为键的表（六个及以上的键都是任务状态）；
 * - 把同一个 TaskStatus 值和两个及以上状态比较的条件；
 * - 直接给 TaskStatus 的 status 属性赋值。
 * 确有理由的登记在下面并写明原因。
 */
const ROOT = resolve(__dirname, '../..')
const DEFINITIONS = ['packages/board-core/src/taskStatus.ts', 'packages/board-core/src/taskRules.ts', 'src/main/store/taskStatus.ts']
const STATUSES = new Set(['todo', 'in_progress', 'review', 'rejected', 'blocked', 'merged', 'released', 'done', 'cancelled'])

/** 文件 → 允许的处数与理由。 */
const ALLOWED: Record<string, { count: number; why: string }> = {
  'src/shared/taskWait.ts': { count: 1, why: '独占申请的状态，不是任务状态' },
  'src/main/store/boardStore.ts': { count: 1, why: 'D-32 旧数据迁移：改的是还没按现有状态解析的原始记录' },
  'src/renderer/attention.ts': { count: 1, why: '任务在「需要注意」里的排序名次' },
  'src/renderer/mainView.ts': { count: 1, why: '打回、挂起的父任务另有显示' },
  'src/renderer/mutexLogic.ts': { count: 2, why: '资源场景：占着或在等资源的任务（D-173 第 6 项，场景逻辑不硬抽）' },
  'src/main/controller/resourceOps.ts': { count: 1, why: '资源场景：执行中或还没派的任务继续持有（同上）' }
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
    { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX, strict: true, noEmit: true, types: [], baseUrl: ROOT, paths: { '@shared/*': ['src/shared/*'], '@flagship/board-core': ['packages/board-core/src/index.ts'] } },
    host
  )
  const checker = program.getTypeChecker()
  /** 声明类型正好是 TaskStatus（按声明而不是按收窄后的类型判断）。 */
  const isTaskStatus = (node: ts.Expression): boolean => {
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
    return literalStatus(e.right) && isTaskStatus(e.left) ? e.left : undefined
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
    if (!files.includes(sf.fileName) || DEFINITIONS.includes(file)) continue
    const report = (node: ts.Node): void => void out.set(file, [...(out.get(file) ?? []), sf.getLineAndCharacterOfPosition(node.getStart()).line + 1])
    const visit = (node: ts.Node): void => {
      if (ts.isArrayLiteralExpression(node) && node.elements.length >= 2 && node.elements.every(literalStatus)) report(node)
      if (ts.isObjectLiteralExpression(node)) {
        const keys = node.properties.flatMap((p) => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? [p.name.text] : []))
        if (keys.length >= 6 && keys.every((k) => STATUSES.has(k))) report(node)
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'status' && isTaskStatus(node.left)) report(node)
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

describe('任务状态只有一份定义', () => {
  it('检查器认得出各种写法', () => {
    const sample = join(ROOT, 'src/shared/__guard_sample__.ts')
    const code = `import type { TaskStatus } from './types'
export const a = new Set(['merged', 'done'])
export const b = { todo: 1, in_progress: 2, review: 3, blocked: 4, done: 5, cancelled: 6 }
export const c = (s: TaskStatus) => s === 'merged' || s === 'released'
export const d = (t: { status: TaskStatus }) => void (t.status = 'todo')
export const e = (s: TaskStatus) => s === 'todo'
export const f = (s: 'done' | 'failed' | 'x') => s === 'done' || s === 'failed'
`
    const base = ts.createCompilerHost({})
    const host: ts.CompilerHost = {
      ...base,
      fileExists: (p) => p === sample || base.fileExists(p),
      getSourceFile: (p, v, ...rest) => (p === sample ? ts.createSourceFile(p, code, v, true) : base.getSourceFile(p, v, ...rest))
    }
    expect(violations([sample], host).get('src/shared/__guard_sample__.ts')).toEqual([2, 3, 4, 5])
  })

  it('定义之外没有状态集合、名称表，也没有绕过入口改状态', () => {
    const found = violations([...sourceFiles(join(ROOT, 'src')), ...sourceFiles(join(ROOT, 'packages/board-core/src')), ...sourceFiles(join(ROOT, 'packages/dsh-plugin/src'))])
    const unexpected = [...found].filter(([file, lines]) => lines.length !== ALLOWED[file]?.count).map(([file, lines]) => `${file}:${lines.join(',')}`)
    const stale = Object.keys(ALLOWED).filter((file) => !found.has(file))
    // 新出现的：改用 board-core 的 taskStatus.ts（没有合适的判断就加在那里），改状态用 setTaskStatus；确实特殊的才登记到 ALLOWED
    expect({ unexpected, stale }).toEqual({ unexpected: [], stale: [] })
  }, 120_000)
})
