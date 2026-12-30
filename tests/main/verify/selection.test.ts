import { describe, expect, it } from 'vitest'
import { listTests, parseReference, parseSelection, resolveSelection, staleTests } from '../../../src/main/verify/selection'

const groups = [
  { name: '界面测试', files: ['e2e/*.spec.ts'], run: 'yarn e2e {files}' },
  { name: '单元测试', files: ['tests/**/*.test.ts', 'e2e/**'], run: 'yarn vitest run {files}' }
]
const files = ['src/a.ts', 'tests/a.test.ts', 'tests/ui/b.test.ts', 'tests/ui/[c].test.ts', 'e2e/keys.spec.ts', 'tests/helpers/x.ts']
const tests = listTests(groups, files)

describe('选测试', () => {
  it('按规则列出每组的测试，一个文件只算进第一组', () => {
    expect(tests.map((t) => t.files)).toEqual([['e2e/keys.spec.ts'], ['tests/a.test.ts', 'tests/ui/[c].test.ts', 'tests/ui/b.test.ts']])
  })

  it('参考命令的输出里只认整行是测试文件的', () => {
    expect(parseReference('改动 3 个文件\n  tests/a.test.ts  \n跳过 tests/ui/b.test.ts\ntests/nope.test.ts\ntests/a.test.ts', tests)).toEqual(['tests/a.test.ts'])
  })

  it('回复里的 JSON 可以包在代码块里；格式不对报错', () => {
    expect(parseSelection('说明\n```json\n{"tests":[{"files":["./tests/a.test.ts"],"reason":"改了 a"}]}\n```')).toEqual({ tests: [{ files: ['tests/a.test.ts'], reason: '改了 a' }], skipped: [] })
    for (const bad of ['没有', '{"tests":1}', '{"tests":[{"files":[]}]}', '{"tests":[{"files":[1]}]}', '{"skipped":[]}']) expect(() => parseSelection(bad), bad).toThrow()
  })

  it('glob 展开；不存在的、一个都没选的不能用', () => {
    const pick = (...f: string[]): string[] => resolveSelection({ tests: [{ files: f, reason: 'r' }], skipped: [] }, tests, [], []).tests.map((t) => t.file)
    expect(pick('tests/ui/*.test.ts')).toEqual(['tests/ui/[c].test.ts', 'tests/ui/b.test.ts'])
    expect(pick('tests/ui/[c].test.ts')).toEqual(['tests/ui/[c].test.ts'])
    expect(() => pick('tests/nope.test.ts')).toThrow('选了不存在的测试：tests/nope.test.ts')
    expect(() => pick('src/**')).toThrow('不存在')
    expect(() => resolveSelection({ tests: [], skipped: [] }, tests, [], [])).toThrow('一个测试也没有选')
  })

  it('memory 里过时的测试：整个路径一致才算；仍然选了它就不能用，并说明原因', () => {
    const memory = '- `tests/old.test.ts`、`tests/a.test.ts` → 改了 `src/gone.ts` 要跑；`tests/ui/*.test.ts`、`tests/gone/*.test.ts`，见 e2e/keys.spec.ts。'
    const stale = staleTests(memory, tests)
    expect(stale).toEqual(['tests/old.test.ts', 'tests/gone/*.test.ts'])
    const go = (f: string): unknown => resolveSelection({ tests: [{ files: ['tests/a.test.ts', f], reason: 'r' }], skipped: [] }, tests, [], [], stale)
    expect(() => go('tests/old.test.ts')).toThrow(/选了不存在的测试：tests\/old\.test\.ts（.*memory/)
    expect(() => go('old.test.ts')).toThrow(/选了不存在的测试：old\.test\.ts$/)
  })

  it('补上参考里没选也没写理由的，和上次没通过的', () => {
    const r = resolveSelection(
      { tests: [{ files: ['tests/a.test.ts'], reason: '改了 a' }], skipped: [{ files: ['tests/ui/b*'], reason: '只是间接引用' }, { files: ['tests/ui/[c].test.ts'], reason: '' }] },
      tests, ['tests/a.test.ts', 'tests/ui/b.test.ts', 'tests/ui/[c].test.ts'], ['e2e/keys.spec.ts', 'e2e/已删除.spec.ts']
    )
    expect(r.tests.map((t) => [t.file, t.auto === true])).toEqual([['e2e/keys.spec.ts', true], ['tests/a.test.ts', false], ['tests/ui/[c].test.ts', true]])
    expect(r.skipped).toEqual([{ files: ['tests/ui/b*'], reason: '只是间接引用' }])
    const declined = resolveSelection({ tests: [{ files: ['tests/a.test.ts'], reason: '改了 a' }], skipped: [{ files: ['e2e/keys.spec.ts'], reason: '这次撤回了那处改动' }] }, tests, [], ['e2e/keys.spec.ts'])
    expect(declined.tests.map((t) => t.file)).toEqual(['tests/a.test.ts'])
  })
})
