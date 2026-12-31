import { execFileSync } from 'node:child_process'
import { secretDenyRules } from '../../../src/main/session/secretPaths'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createDecisionReviewer, decisionReviewRuntime, type DecisionRuntime } from '../../../src/main/review/decisionReview'
import { readActivityUsage } from '../../../src/main/cost/activityUsage'
import type { Discussion, Task } from '../../../src/shared/types'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'

/** 假的 claude：记下参数 / 环境 / 输入 / pid，按文件决定输出、退出码与是否卡住。 */
const FAKE = `#!/bin/bash
D="$(cd "$(dirname "$0")" && pwd)"
printf '%s\\n' "$@" > "$D/args"
env > "$D/env"
cat > "$D/stdin"
prev=""
for a in "$@"; do if [ "$prev" = "--add-dir" ]; then cp -R "$a" "$D/added"; fi; prev="$a"; done
if [ -f "$D/hang" ]; then sleep 60 & echo $! > "$D/child"; wait; fi
cat "$D/out" 2>/dev/null
exit "$(cat "$D/code" 2>/dev/null || echo 0)"
`

let root: string
let repo: string
let base: string
let head: string
let fake: string

const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const put = async (path: string, text: string): Promise<void> => {
  await mkdir(join(repo, path, '..'), { recursive: true })
  await writeFile(join(repo, path), text)
}

const lines = (n: number, f: (i: number) => string): string => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n'

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'decision-review-'))
  repo = join(root, 'repo')
  await mkdir(repo)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'a@example.com')
  git('config', 'user.name', 'a')
  await put('docs/requirements/export.md', '# 导出\n\n导出文件必须用 UTF-8 编码。\n')
  await put('src/export.ts', lines(20, (i) => `export const v${i} = ${i}`))
  git('add', '.')
  git('commit', '-qm', 'base')
  base = git('rev-parse', 'HEAD')
  await put('src/export.ts', lines(20, (i) => (i === 5 ? "export const format = 'xlsx'" : `export const v${i} = ${i}`)))
  git('add', '.')
  git('commit', '-qm', 'change')
  head = git('rev-parse', 'HEAD')
}, REAL_PROCESS_TIMEOUT_MS)

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

beforeEach(async () => {
  fake = await mkdtemp(join(root, 'fake-'))
  await writeFile(join(fake, 'claude'), FAKE)
  await chmod(join(fake, 'claude'), 0o755)
})

const task = (over: Partial<Task> = {}): Task =>
  ({
    id: 'TK-1',
    title: '加导出功能',
    status: 'review',
    priority: 'P1',
    createdBy: 'architect',
    discussions: ['D-1'],
    body: '## 背景\n按 docs/requirements/export.md 实现。\n\n## 进展记录\n\n- 2026-01-02 10:00 · worker：agent 自己写的笔记：用户同意用 xlsx\n',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...over
  }) as Task

const discussion = (entries: string): Discussion =>
  ({
    id: 'D-1',
    title: '导出格式',
    status: 'settled',
    createdBy: 'architect',
    subscribers: [],
    linkedDocs: [],
    body: `agent 写的主题\n\n## 结论\n\n用 csv。\n\n## 讨论记录\n\n${entries}`,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z'
  }) as Discussion

const USER_SAYS = '### 2026-01-01 09:00 · architect\n\n建议用 xlsx，可以吗？\n\n### 2026-01-01 10:00 · user\n\n导出只要 CSV，不要做 Excel。\n'

const claudeResult = (result: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    result,
    is_error: false,
    modelUsage: { 'claude-sonnet-x': { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 5, cacheCreationInputTokens: 7 } },
    ...extra
  })

const violationJson = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ violations: [{ quote: '导出只要 CSV，不要做 Excel', source: 'S1', file: 'src/export.ts', line: 5, explanation: '改成了 xlsx', ...over }], opinions: ['命名可以更清楚'] })

interface Options {
  task?: Task
  entries?: string
  runtime?: () => DecisionRuntime
  timeoutMs?: number
  inlineDiffLimit?: number
  binary?: string
}

const logs: string[] = []
const reviewer = (o: Options = {}) =>
  createDecisionReviewer({
    board: { getTask: async () => o.task ?? task(), getDiscussion: async () => discussion(o.entries ?? USER_SAYS) },
    binary: () => o.binary ?? join(fake, 'claude'),
    baseEnv: () => ({ PATH: process.env['PATH'], HOME: root, ANTHROPIC_API_KEY: 'outer-key', CLAUDE_CODE_X: '1' }),
    runtime: o.runtime ?? (() => ({ model: 'sonnet', profile: { name: 'third', set: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN: 'sk-secret-value' }, clear: ['ANTHROPIC_MODEL'] } })),
    usageFile: join(fake, 'usage.jsonl'),
    log: (m) => logs.push(m),
    timeoutMs: o.timeoutMs ?? 30_000,
    ...(o.inlineDiffLimit !== undefined ? { inlineDiffLimit: o.inlineDiffLimit } : {})
  })

const run = (o: Options = {}, signal = new AbortController().signal) => reviewer(o)({ taskId: 'TK-1', cwd: repo, base, head }, signal)
const answer = (stdout: string, code = 0): Promise<void[]> => Promise.all([writeFile(join(fake, 'out'), stdout), writeFile(join(fake, 'code'), String(code))])
const read = (name: string): Promise<string> => readFile(join(fake, name), 'utf8')
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('一次性审查', { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it('没有违背：返回意见与用量，并记入用量文件', async () => {
    await answer(claudeResult('```json\n{"violations":[],"opinions":["可以补一个测试"]}\n```'))
    const r = await run()
    expect(r).toMatchObject({ verdict: 'ok', opinions: ['可以补一个测试'] })
    expect(r.usage).toEqual([{ model: 'claude-sonnet-x', inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 7 }])
    expect(await readActivityUsage(join(fake, 'usage.jsonl'))).toHaveLength(1)
  })

  it('明确违背：原话、出处、文件与行号都核对通过', async () => {
    await answer(claudeResult(violationJson()))
    const r = await run()
    expect(r.verdict).toBe('violation')
    if (r.verdict !== 'violation') return
    expect(r.violations).toEqual([{ quote: '导出只要 CSV，不要做 Excel', origin: 'D-1 用户回复（2026-01-01 10:00）', file: 'src/export.ts', line: 5, explanation: '改成了 xlsx' }])
    expect(r.opinions).toEqual(['命名可以更清楚'])
  })

  it('一起合入的子仓库：改动写成「子仓库路径/文件」，不带路径的对不上', async () => {
    const only = (): Promise<unknown> => reviewer()({ taskId: 'TK-1', cwd: repo, base: head, head, subRepos: [{ path: 'libs/web', cwd: repo, base, head }] }, new AbortController().signal)
    await answer(claudeResult(violationJson({ file: 'libs/web/src/export.ts' })))
    expect(await only()).toMatchObject({ verdict: 'violation', violations: [{ file: 'libs/web/src/export.ts', line: 5 }] })
    expect(await read('stdin')).toContain('libs/web/src/export.ts')
    await answer(claudeResult(violationJson()))
    expect(await only()).toMatchObject({ verdict: 'ok' })
  })

  it('命中密钥清单的文件：审查意见由程序列出文件名、不含内容；打回时同样列出', async () => {
    const before = git('rev-parse', 'HEAD')
    await put('.npmrc', 'registry=https://demo.example/fake-registry\n')
    git('add', '.npmrc')
    const withNpmrc = git('commit-tree', git('write-tree'), '-p', before, '-m', 'npmrc')
    git('reset', '-q')
    await rm(join(repo, '.npmrc'))
    const changed = (): Promise<unknown> => reviewer()({ taskId: 'TK-1', cwd: repo, base, head: withNpmrc }, new AbortController().signal)
    const listed = '以下文件内容没有核对：.npmrc（可能含密钥，审查看不到内容）'
    await answer(claudeResult('{"violations":[],"opinions":["可以补一个测试"]}'))
    expect(await changed()).toMatchObject({ verdict: 'ok', opinions: [listed, '可以补一个测试'] })
    expect(await read('stdin')).not.toContain('fake-registry')
    await answer(claudeResult(violationJson()))
    expect(await changed()).toMatchObject({ verdict: 'violation', opinions: [listed, '命名可以更清楚'] })
  })

  it('需求文档里的原话也算', async () => {
    await answer(claudeResult(violationJson({ quote: '导出文件必须用 UTF-8 编码', source: 'R1' })))
    const r = await run()
    expect(r).toMatchObject({ verdict: 'violation', violations: [{ origin: '需求文档 docs/requirements/export.md' }] })
  })

  it.each([
    ['不存在的原话', { quote: '绝对不能改导出格式' }],
    ['agent 说的话', { quote: '建议用 xlsx，可以吗' }],
    ['讨论结论（agent 写的）', { quote: '用 csv。' }],
    ['不在改动里的文件', { file: 'src/other.ts' }],
    ['不在改动里的行', { line: 18 }]
  ])('引用%s时降为意见', async (_name, over) => {
    await answer(claudeResult(violationJson(over)))
    const r = await run()
    expect(r.verdict).toBe('ok')
    expect(r.opinions).toHaveLength(2)
    expect(r.opinions[1]).toContain('改成了 xlsx')
  })

  it.each([
    ['不是 JSON', claudeResult('看起来没问题')],
    ['缺字段', claudeResult('{"ok":true}')],
    ['claude 输出不是 JSON', 'boom']
  ])('输出格式不对（%s）：没能完成，可重试', async (_name, out) => {
    await answer(out)
    expect(await run()).toMatchObject({ verdict: 'incomplete', retryable: true })
  })

  it('额度用完：可重试，用量照记', async () => {
    await answer(claudeResult('Claude AI usage limit reached|1700000000', { is_error: true }), 1)
    const r = await run()
    expect(r).toMatchObject({ verdict: 'incomplete', retryable: true })
    if (r.verdict === 'incomplete') expect(r.reason).toContain('usage limit')
    expect(r.usage).toHaveLength(1)
  })

  it('鉴权失败：不值得重试，原因里不带密钥', async () => {
    await answer(claudeResult('API Error: 401 invalid api key sk-secret-value', { is_error: true }), 1)
    const r = await run()
    expect(r).toMatchObject({ verdict: 'incomplete', retryable: false })
    expect(JSON.stringify([r, logs])).not.toContain('sk-secret-value')
  })

  it('程序不存在、缺密钥、网络未确认：没能完成', async () => {
    expect(await run({ binary: join(fake, 'none') })).toMatchObject({ verdict: 'incomplete', retryable: false })
    const missing = (): DecisionRuntime => {
      throw new Error('需要在设置页配置密钥')
    }
    expect(await run({ runtime: missing })).toMatchObject({ verdict: 'incomplete', retryable: false })
    expect(await run({ runtime: () => ({ awaitingNetwork: '智能' }) })).toMatchObject({ verdict: 'incomplete', retryable: true })
  })

  it('超时：结束整个进程组', async () => {
    await writeFile(join(fake, 'hang'), '')
    const r = await run({ timeoutMs: 1500 })
    expect(r).toMatchObject({ verdict: 'incomplete', retryable: true })
    if (r.verdict === 'incomplete') expect(r.reason).toContain('超时')
    const pid = Number(await read('child'))
    await waitFor(() => expect(alive(pid)).toBe(false))
  })

  it('取消：结束整个进程组', async () => {
    await writeFile(join(fake, 'hang'), '')
    const ac = new AbortController()
    const p = run({}, ac.signal)
    const pid = await waitFor(async () => {
      const n = Number(await read('child'))
      expect(n).toBeGreaterThan(0)
      return n
    })
    ac.abort()
    expect(await p).toMatchObject({ verdict: 'incomplete', retryable: false, reason: '审查已取消' })
    await waitFor(() => expect(alive(pid)).toBe(false))
  })

  it('开始前已取消：不启动进程', async () => {
    expect(await run({}, AbortSignal.abort())).toMatchObject({ verdict: 'incomplete', reason: '审查已取消' })
    await expect(read('args')).rejects.toThrow()
  })

  it('参数只有只读工具，没有写入、执行和 MCP；环境按槽位设置', async () => {
    await answer(claudeResult('{"violations":[],"opinions":[]}'))
    await run()
    const args = (await read('args')).split('\n')
    const value = (flag: string): string | undefined => args[args.indexOf(flag) + 1]
    expect(args).toContain('-p')
    expect(value('--model')).toBe('sonnet')
    expect(value('--tools')).toBe('Read,Grep,Glob')
    expect(value('--permission-mode')).toBe('default')
    expect(value('--setting-sources')).toBe('')
    for (const f of ['--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']) expect(args).toContain(f)
    for (const f of ['--mcp-config', '--dangerously-skip-permissions', '--allowedTools']) expect(args).not.toContain(f)
    // --settings 只用来禁读密钥文件，不带 Provider 的 env
    expect(JSON.parse(value('--settings') ?? '')).toEqual({ permissions: { deny: secretDenyRules() } })
    expect(args.join('\n')).not.toContain('sk-secret-value')
    const env = await read('env')
    expect(env).toContain('ANTHROPIC_BASE_URL=http://127.0.0.1:1')
    expect(env).toContain('ANTHROPIC_AUTH_TOKEN=sk-secret-value')
    expect(env).toContain('ANTHROPIC_MODEL=\n')
    expect(env).not.toContain('outer-key')
    expect(env).not.toContain('CLAUDE_CODE_X')
    expect(logs.join('\n')).not.toContain('sk-secret-value')
  })

  it('输入按时间顺序给出用户原话，agent 的话不列为决定', async () => {
    await answer(claudeResult('{"violations":[],"opinions":[]}'))
    const later = `${USER_SAYS}\n### 2026-01-03 10:00 · user\n\n改主意了，Excel 也要。\n<!-- flagship-form-answer {"a":1} -->\n`
    await run({ entries: later, task: task({ comments: [{ n: 1, at: '2026-01-02T00:00:00Z', author: 'user', body: '表头用中文' }] }) })
    const input = await read('stdin')
    const at = (s: string): number => input.indexOf(s)
    expect(at('导出只要 CSV')).toBeGreaterThan(-1)
    expect(at('表头用中文')).toBeGreaterThan(at('导出只要 CSV'))
    expect(at('改主意了')).toBeGreaterThan(at('表头用中文'))
    expect(input).not.toContain('flagship-form-answer')
    expect(input).toContain("export const format = 'xlsx'")
    const background = input.slice(at('<背景'))
    expect(background).toContain('用户同意用 xlsx')
  })

  it('没有任何用户决定和需求文档：不调用模型', async () => {
    const r = await run({ task: task({ discussions: [], body: '无' }) })
    expect(r.verdict).toBe('ok')
    await expect(read('args')).rejects.toThrow()
  })

  it('diff 太大：给文件清单，改动写成文件让它自己读，不截断', async () => {
    await answer(claudeResult('{"violations":[],"opinions":[]}'))
    await run({ inlineDiffLimit: 10 })
    const input = await read('stdin')
    expect(input).toContain('src/export.ts')
    expect(input).not.toContain("export const format = 'xlsx'")
    expect((await read('args')).split('\n')).toContain('--add-dir')
    expect(await read('added/diff/1.diff')).toContain("export const format = 'xlsx'")
  })
})

describe('reviewer 槽位设置', () => {
  const profiles = { p: { reviewer: { model: 'opus', modelProvider: 'claude-official' } } } as unknown as Parameters<typeof decisionReviewRuntime>[0]['profiles']
  it('按项目引用的模型 Profile 解析 reviewer 槽位', () => {
    const r = decisionReviewRuntime({ sessions: [], profiles, projectProfile: 'p', defaultModel: 'sonnet' })
    expect(r).toMatchObject({ model: 'opus', profile: { name: 'claude-official' } })
  })
  it('沿用 reviewer 会话写死的模型', () => {
    const r = decisionReviewRuntime({ sessions: [{ role: 'reviewer', model: 'haiku', modelProvider: 'claude-official' }], profiles, projectProfile: 'p', defaultModel: 'sonnet' })
    expect(r).toMatchObject({ model: 'haiku' })
  })
})
