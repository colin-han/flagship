import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { readActivityUsage } from '../../../src/main/cost/activityUsage'
import { MemoryStore } from '../../../src/main/store/memoryStore'
import { createTestSelector, type SelectInput } from '../../../src/main/verify/testSelector'
import { readVerifyMemory } from '../../../src/main/verify/verifyMemory'

/** 假的 claude：记下参数和输入，按文件输出。 */
const FAKE = `#!/bin/bash
D="$(dirname "$0")"
printf '%s\\n' "$@" > "$D/args"
cat > "$D/stdin"
prev=""
for a in "$@"; do if [ "$prev" = "--add-dir" ]; then cp -R "$a" "$D/added"; fi; prev="$a"; done
cat "$D/out"
`
let root: string
let input: SelectInput
const git = (...args: string[]): string => execFileSync('git', args, { cwd: join(root, 'repo'), encoding: 'utf8' }).trim()
const commit = async (text: string): Promise<string> => {
  await writeFile(join(root, 'repo/a.ts'), text)
  git('add', '.')
  git('commit', '-qm', 'x')
  return git('rev-parse', 'HEAD')
}
const answer = (result: string, over: object = {}): Promise<void> =>
  writeFile(join(root, 'out'), JSON.stringify({ type: 'result', is_error: false, result, modelUsage: { m: { inputTokens: 5, outputTokens: 2 } }, ...over }))
const select = (over: Partial<SelectInput> = {}): ReturnType<ReturnType<typeof createTestSelector>> =>
  createTestSelector({ binary: () => join(root, 'claude'), baseEnv: () => process.env, runtime: () => ({ model: 'sonnet', profile: { name: 'third', set: {}, clear: [] } }), usageFile: join(root, 'usage.jsonl') })({ ...input, ...over }, new AbortController().signal)

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'verify-select-'))
  await writeFile(join(root, 'claude'), FAKE)
  await chmod(join(root, 'claude'), 0o755)
  await mkdir(join(root, 'repo'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'a@example.invalid')
  git('config', 'user.name', 'a')
  const base = await commit('one\n')
  input = {
    taskId: 'TK-1', cwd: join(root, 'repo'), base, head: await commit('two\n'), background: '任务说明', memory: '改快捷键要跑布局测试', staleInMemory: [],
    tests: [{ group: { name: '单元', files: [], run: '' }, files: ['tests/a.test.ts', 'tests/b.test.ts'] }], reference: ['tests/a.test.ts'], failedBefore: ['tests/b.test.ts']
  }
})
afterAll(() => rm(root, { recursive: true, force: true }))

it('只给读和搜索的工具；输入带改动、任务、memory、清单与参考；记下用量', async () => {
  await answer('{"tests":[{"files":["tests/a.test.ts"],"reason":"改了 a"}],"skipped":[]}')
  expect(await select()).toMatchObject({ ok: true, raw: { tests: [{ files: ['tests/a.test.ts'], reason: '改了 a' }] }, usage: [{ model: 'm', inputTokens: 5 }] })
  const args = await readFile(join(root, 'args'), 'utf8')
  expect(args).toContain('--tools\nRead,Grep,Glob\n')
  expect(args).toContain('--strict-mcp-config')
  const stdin = await readFile(join(root, 'stdin'), 'utf8')
  for (const x of ['+ two', '任务说明', '改快捷键要跑布局测试', 'tests/a.test.ts（参考）', '上次没通过的测试']) expect(stdin).toContain(x)
  expect(await readActivityUsage(join(root, 'usage.jsonl'))).toHaveLength(1)
})

it('改动太大：写成文件给它读；格式不对可以重试', async () => {
  const head = await commit(`${'长'.repeat(160_000)}\n`)
  await answer('我觉得都要跑')
  expect(await select({ head })).toMatchObject({ ok: false, retryable: true, reason: expect.stringContaining('输出格式不对') as string })
  expect(await readFile(join(root, 'stdin'), 'utf8')).toContain('改动太大')
  expect(await readFile(join(root, 'added/1.diff'), 'utf8')).toContain('长长长')
})

it('memory：没写过时用仓库里的初始内容；用户改过、清空过的以用户的为准', async () => {
  const store = new MemoryStore(join(root, 'data'))
  let reads = 0
  const read = (): Promise<{ content: string; version: string }> => readVerifyMemory(store, async () => { reads++; return '初始规律\n' }, 'flagship')
  const first = await read()
  expect(first.content).toContain('初始规律')
  const cleared = await store.update('verify', '', first.version, 'user')
  expect([(await read()).content, cleared.content, reads]).toEqual(['', '', 1])
})
