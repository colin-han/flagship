import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 守护（TK-741）：合并检查的字段只在 src/shared/mergeCheckFields.ts 里定义（domain-models.md 模型 7）。
 * 别处手写一份字段名单或参数 schema（对象字面量里同时列出几个合并检查字段，或字符串数组里列出它们）就失败；
 * 要的是字段表时用 mergeCheckKeys / MERGE_CHECK_FIELDS，要的是 MCP 参数时用 mergeChecksParam。
 * 只认「几个专有字段名一起出现在同一个字面量里」，单独读写某个字段（如 cfg.full.autoRelease）不算。
 */
const ROOT = resolve(__dirname, '../..')
const DEFINITION = 'src/shared/mergeCheckFields.ts'

/** 专有字段名（不含 commands / name / files 这类到处都有的名字）。一个字面量里出现 MIN 个以上才算名单。 */
const FIELD_NAMES = ['tiers', 'full', 'verify', 'quick', 'nightly', 'nightlyAt', 'autoRelease', 'testCommand', 'testFiles', 'reference', 'groups', 'required', 'retry', 'slot']
const MIN = 4
/** 超过这个长度的字面量不当作名单（整个文件、大表） */
const MAX_BLOCK = 2500

/**
 * 确需例外的文件（相对仓库根目录）：路径 → 写明原因。
 * 只登记「读写合并检查的值、不是手写名单」的地方。
 */
const EXEMPT: Readonly<Record<string, string>> = {
  'src/renderer/mergeChecksLogic.ts': '编辑表单的状态（扁平化的表单字段）与 MergeChecks 互转，字段名单就是表单本身；校验仍走 normalizeMergeChecks',
}

const nameAlt = FIELD_NAMES.join('|')
/** 对象字面量认「名字:」（属性名）；数组字面量认字符串（名单）。函数调用里的字符串参数（如 mergeCheckKeys('full')）不算。 */
const KEY = new RegExp(`\\b(${nameAlt})\\s*:`, 'g')
const STRING = new RegExp(`['"\`](${nameAlt})['"\`]`, 'g')

/** 文本里第 i 个字符所在的行号（从 1 开始） */
const lineOf = (text: string, i: number): number => text.slice(0, i).split('\n').length

/** 找出列出了 MIN 个以上专有字段名的字面量（对象 / 数组），返回起始位置与其中的名字。 */
export function fieldLiterals(text: string): Array<{ at: number; names: string[] }> {
  const out: Array<{ at: number; names: string[] }> = []
  let reportedEnd = -1
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if ((c !== '{' && c !== '[') || i < reportedEnd) continue
    const close = c === '{' ? '}' : ']'
    let depth = 0
    let end = -1
    for (let j = i; j < text.length && j - i <= MAX_BLOCK; j++) {
      if (text[j] === c) depth++
      else if (text[j] === close && --depth === 0) {
        end = j
        break
      }
    }
    if (end < 0) continue
    const body = text.slice(i, end + 1)
    const names = new Set<string>()
    for (const m of body.matchAll(c === '{' ? KEY : STRING)) names.add(m[1] ?? '')
    names.delete('')
    if (names.size >= MIN) {
      out.push({ at: i, names: [...names].sort() })
      reportedEnd = end
    }
  }
  return out
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name)
    if (d.isDirectory()) return d.name === 'node_modules' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(d.name) && !/\.test\.|\.d\.ts$/.test(d.name) ? [path] : []
  })
}

const scan = (dirs: string[]): string[] =>
  dirs.flatMap((d) =>
    sourceFiles(join(ROOT, d)).flatMap((file) => {
      const rel = relative(ROOT, file)
      if (rel === DEFINITION || rel in EXEMPT) return []
      const text = readFileSync(file, 'utf8')
      return fieldLiterals(text).map((f) => `${rel}:${lineOf(text, f.at)} 手写了合并检查的字段名单（${f.names.join(', ')}）`)
    })
  )

describe('合并检查的字段只在一处定义（TK-741）', () => {
  it('规则认得出手写的名单和参数 schema', () => {
    const bad = [
      "const keys = ['nightlyAt', 'autoRelease', 'testCommand', 'testFiles']",
      "const schema = z.object({ tiers: z.array(z.any()), full: z.any(), verify: z.any(), quick: z.any() })",
      "const fields = { full: {}, verify: {}, quick: {}, tiers: [] }"
    ]
    for (const src of bad) expect(fieldLiterals(src).length, src).toBe(1)
  })

  it('规则不误报：单独读写某个字段，或只列出少数几个', () => {
    const ok = [
      'const on = cfg.full?.autoRelease === true',
      'const at = form.nightlyAt ?? "20:00"',
      "const pair = { full: 1, verify: 2 }",
      "const names = ['testCommand', 'testFiles']"
    ]
    for (const src of ok) expect(fieldLiterals(src), src).toEqual([])
  })

  it('src 和 packages 里没有模型之外的字段名单', () => {
    expect(scan(['src', 'packages'])).toEqual([])
  })
})
