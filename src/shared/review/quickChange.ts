import { buildSegments, type DiffLine } from './reviewDiff'
import type { ReviewCheckRun, ReviewChecks, ReviewFile, ReviewFileInfo } from './types'

/** 小改动直改的规则（docs/requirements/quick-change.md §4 / §5）。纯函数。 */

/** 功能代码增删合计必须少于它；功能代码文件数不超过 QUICK_MAX_FILES。 */
export const QUICK_LINE_LIMIT = 50
export const QUICK_MAX_FILES = 3

const LOCK_FILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'deno.lock',
  'Cargo.lock', 'Gemfile.lock', 'composer.lock', 'poetry.lock', 'uv.lock', 'pdm.lock', 'Pipfile.lock', 'go.sum', 'flake.lock',
  'gradle.lockfile', 'Podfile.lock', 'Package.resolved', 'packages.lock.json', 'mix.lock', 'pubspec.lock'
])
export const isLockFile = (path: string): boolean => LOCK_FILES.has(path.slice(path.lastIndexOf('/') + 1))

export interface QuickSize {
  lines: number
  files: number
  /** 超限的原因；没超限为 undefined */
  over?: string
}

/** 规模：单元测试和锁文件不计，其余（含文档、配置）都算功能代码。 */
export function quickSizeOf(files: readonly ReviewFileInfo[]): QuickSize {
  const counted = files.filter((f) => f.group === 'code' && !isLockFile(f.path))
  const lines = counted.reduce((s, f) => s + f.added + f.removed, 0)
  const why = [
    ...(lines >= QUICK_LINE_LIMIT ? [`功能代码改动 ${lines} 行（须少于 ${QUICK_LINE_LIMIT} 行）`] : []),
    ...(counted.length > QUICK_MAX_FILES ? [`功能代码改动 ${counted.length} 个文件（最多 ${QUICK_MAX_FILES} 个）`] : []),
    // 过大的文件不读内容，行数算不出来
    ...counted.filter((f) => f.kind === 'large').map((f) => `${f.path} 过大，无法统计行数`)
  ]
  return { lines, files: counted.length, ...(why.length > 0 ? { over: why.join('；') } : {}) }
}

/** 要运行的单元测试：改了或新增的；删掉的没有东西可跑。 */
export const testsToRun = (files: readonly ReviewFileInfo[]): string[] => files.filter((f) => f.group === 'test' && f.change !== 'deleted').map((f) => f.path)

export const FILES_PLACEHOLDER = '{files}'

/** `{files}` 写在引号里时，文件名的转义会失效（文件名里的 `$(…)` 会被执行）：不允许。 */
export function filesPlaceholderQuoted(command: string): boolean {
  let quote = ''
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string
    if (command.startsWith(FILES_PLACEHOLDER, i) && quote !== '') return true
    if (c === '\\' && quote !== "'") i++
    else if (quote !== '') quote = c === quote ? '' : quote
    else if (c === "'" || c === '"' || c === '`') quote = c
  }
  return false
}

/** 单引号包起来，文件名里的任何字符都不会被 shell 解释；`-` 开头的加 `./`，不会被当成选项。 */
export const shellQuotePath = (path: string): string => `'${(path.startsWith('-') ? `./${path}` : path).replace(/'/g, `'\\''`)}'`

export const fillFiles = (command: string, files: readonly string[]): string => command.split(FILES_PLACEHOLDER).join(files.map(shellQuotePath).join(' '))

const failed = (runs: readonly ReviewCheckRun[] | undefined): boolean => runs?.some((r) => r.status !== 'passed') ?? false

/** 不能合入的原因：直改检查没通过，或改了单元测试却没有跑过 / 没有全部通过；可以合入返回 undefined。 */
export function checksBlockMerge(checks: ReviewChecks, files: readonly ReviewFileInfo[]): string | undefined {
  if (failed(checks.direct)) return '直改检查没有通过'
  if (failed(checks.tests)) return '修改的单元测试没有通过'
  if (testsToRun(files).length > 0 && !checks.tests?.length) return '修改的单元测试还没有运行'
  return undefined
}

const CONTEXT = 3

/** 一个文件的改动内容：删了哪些行、加了哪些行，以及紧挨着的上下文；不含行号，所以别处的改动不影响它。 */
function changeKey(f: ReviewFile): unknown {
  const head = [f.path, f.oldPath ?? '', f.change, f.kind, f.oldId?.split(':')[0] ?? '', f.newId?.split(':')[0] ?? '']
  if (f.kind !== 'text') return [...head, f.oldId ?? '', f.newId ?? '']
  const segs = buildSegments(f.oldText, f.newText)
  const text = (l: DiffLine): string => `${l.noEol ? '⊘' : ' '}${l.text}`
  return [
    ...head,
    ...segs.map((s, i) => {
      if (s.kind === 'change') return ['change', s.dels.map(text), s.adds.map(text)]
      const lines = s.lines.map(text)
      const after = i > 0 ? lines.slice(0, CONTEXT) : []
      const before = i < segs.length - 1 ? lines.slice(-CONTEXT) : []
      return ['same', after, before]
    })
  ]
}

/** 两版的改动是否一样（合入最新的主工作分支后，判断要不要请用户再看一遍）。 */
export function sameChanges(a: readonly ReviewFile[], b: readonly ReviewFile[]): boolean {
  const key = (files: readonly ReviewFile[]): string => JSON.stringify([...files].sort((x, y) => (x.path < y.path ? -1 : 1)).map(changeKey))
  return key(a) === key(b)
}
