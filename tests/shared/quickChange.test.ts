import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { checksBlockMerge, filesPlaceholderQuoted, fillFiles, quickSizeOf, sameChanges, shellQuotePath, testsToRun } from '../../src/shared/review/quickChange'
import type { ReviewFile, ReviewFileInfo } from '../../src/shared/review/types'

const info = (path: string, added: number, removed = 0, group: 'code' | 'test' = 'code', change: ReviewFileInfo['change'] = 'modified'): ReviewFileInfo => ({ path, change, kind: 'text', group, added, removed })
const text = (path: string, oldText: string, newText: string): ReviewFile => ({ ...info(path, 1, 1), oldId: '100644:a', newId: '100644:b', oldText, newText })

describe('直改规模', () => {
  it('49 行可以，50 行超限（增加和删除合计）', () => {
    expect(quickSizeOf([info('a.ts', 40, 9)])).toEqual({ lines: 49, files: 1 })
    expect(quickSizeOf([info('a.ts', 40, 10)]).over).toContain('50 行')
  })
  it('单元测试和锁文件不计；文档、配置都算', () => {
    expect(quickSizeOf([info('a.ts', 49), info('tests/a.test.ts', 100, 0, 'test'), info('yarn.lock', 900), info('sub/go.sum', 900)])).toEqual({ lines: 49, files: 1 })
    expect(quickSizeOf([info('a.ts', 30), info('docs/a.md', 15), info('x.json', 5)]).over).toBeDefined()
  })
  it('3 个功能文件可以，4 个超限；过大的文件算超限', () => {
    const f = ['a', 'b', 'c', 'd'].map((n) => info(`${n}.ts`, 1))
    expect(quickSizeOf(f.slice(0, 3)).over).toBeUndefined()
    expect(quickSizeOf(f).over).toContain('4 个文件')
    expect(quickSizeOf([{ ...info('big.txt', 0), kind: 'large' }]).over).toContain('无法统计')
  })
})

describe('{files}', () => {
  it('文件名里的任何字符都不会被 shell 解释', () => {
    const files = ['a b.ts', "it's.ts", '$(touch pwned).ts', '`id`;x.ts', '-rf', 'a\nb.ts', '中文.ts']
    const out = execFileSync('bash', ['-c', fillFiles(`printf '%s\\0' {files}`, files)], { encoding: 'utf8' })
    expect(out.split('\0').slice(0, -1)).toEqual(files.map((f) => (f === '-rf' ? './-rf' : f)))
    expect(shellQuotePath("it's")).toBe(`'it'\\''s'`)
  })
  it('写在引号里的占位符能识别出来', () => {
    for (const c of ['run "{files}"', "run '{files}'", 'sh -c "x {files}"', 'x `y {files}`']) expect(filesPlaceholderQuoted(c), c).toBe(true)
    for (const c of ['run {files}', 'run "a" {files}', "run 'a\"' {files}", 'run \\" {files}']) expect(filesPlaceholderQuoted(c), c).toBe(false)
  })
})

describe('能不能合入', () => {
  const tests = [info('a.test.ts', 1, 0, 'test')]
  const pass = { command: 'x', status: 'passed' as const, output: '' }
  it('没设置检查、没改测试可以合入；改了测试必须跑过且通过', () => {
    expect(checksBlockMerge({}, [info('a.ts', 1)])).toBeUndefined()
    expect(checksBlockMerge({}, tests)).toContain('还没有运行')
    expect(checksBlockMerge({ tests: [pass] }, tests)).toBeUndefined()
    expect(checksBlockMerge({ tests: [{ ...pass, status: 'failed' }] }, tests)).toContain('没有通过')
    expect(checksBlockMerge({ direct: [{ ...pass, status: 'running' }] }, [])).toContain('没有通过')
  })
  it('删掉的测试没有东西可跑', () => {
    expect(testsToRun([info('a.test.ts', 0, 3, 'test', 'deleted')])).toEqual([])
  })
})

describe('两版改动是否一样', () => {
  const body = Array.from({ length: 20 }, (_, i) => `l${i}`)
  const mk = (head: string[], line: string): ReviewFile => text('a.ts', [...head, ...body, ''].join('\n'), [...head, ...body.map((l, i) => (i === 10 ? line : l)), ''].join('\n'))
  it('别处多了几行、行号移动：一样', () => {
    expect(sameChanges([mk([], 'x')], [mk(['new1', 'new2'], 'x')])).toBe(true)
  })
  it('改的内容、紧挨着的上下文、文件清单、权限变了：不一样', () => {
    expect(sameChanges([mk([], 'x')], [mk([], 'y')])).toBe(false)
    const near = mk([], 'x')
    expect(sameChanges([near], [{ ...near, oldText: near.oldText?.replace('l9\n', 'L9\n') ?? '', newText: near.newText?.replace('l9\n', 'L9\n') ?? '' }])).toBe(false)
    expect(sameChanges([mk([], 'x')], [mk([], 'x'), text('b.ts', 'a', 'b')])).toBe(false)
    expect(sameChanges([near], [{ ...near, newId: '100755:b' }])).toBe(false)
  })
})
