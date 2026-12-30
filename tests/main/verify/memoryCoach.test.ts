import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FoundMiss } from '../../../src/main/fullTest/blameService'
import { MemoryStore } from '../../../src/main/store/memoryStore'
import { MAX_REPLAYS, MemoryCoach, parseProposal, type MemoryCoachDeps } from '../../../src/main/verify/memoryCoach'
import { RULES_HEADING } from '../../../src/main/verify/memoryRules'
import type { SelectInput, SelectResult } from '../../../src/main/verify/testSelector'
import type { VerifyConfig } from '../../../src/shared/mergeChecks'
import { VERIFY_MEMORY, type VerifyRecord } from '../../../src/shared/verify'

const KEYS = 'e2e/keys.spec.ts'
const MENU = 'e2e/menu.spec.ts'
const RULE = '改了快捷键列表 → 选 e2e/keys.spec.ts，列表变高会超出弹层'
const USER_TEXT = '# 规律\n\n- 用户写的\n'

let dir: string
let store: MemoryStore
let config: VerifyConfig | undefined
let records: VerifyRecord[]
let told: string[]
let asked: string[]
let selected: SelectInput[]
let answer: () => { ok: true; value: string } | { ok: false; reason: string; retryable: boolean }
/** 用某份 memory 给某个任务选测试 */
let choose: (i: SelectInput) => string[] | { reason: string; retryable: boolean }
let gone: string[]

const record = (n: number, taskId: string, over: Partial<VerifyRecord> = {}): VerifyRecord => ({ n, taskId, base: `base${n}`, head: `head${n}`, changed: 1, startedAt: '', at: new Date(n * 1000).toISOString(), outcome: 'passed', tests: [], skipped: [], reference: [], runs: [], stable: [], flaky: [], usage: [], memory: '', ...over })
const miss = (r: VerifyRecord, file = KEYS): FoundMiss => ({ taskId: r.taskId, fixId: 'TK-90', tests: [`${file} › 甲`], files: [file], record: r, output: '超出弹层' })
const propose = (x: { why?: string; add?: string[]; remove?: string[] }): void => void (answer = () => ({ ok: true, value: JSON.stringify({ why: '没想到弹层高度', add: [], remove: [], ...x }) }))

function coach(): MemoryCoach {
  const git: MemoryCoachDeps['git'] = async (_cwd, args) => {
    if (args[0] === 'merge-tree') return { code: gone.includes(args.at(-1) as string) ? 128 : 0, stdout: `tree-${args.at(-1)}\n`, stderr: '' }
    if (args[0] === 'commit-tree') return { code: 0, stdout: `c-${args[1]}\n`, stderr: '' }
    if (args[0] === 'ls-tree') return { code: 0, stdout: [KEYS, MENU, 'src/a.ts'].join('\0'), stderr: '' }
    throw new Error(`没有准备 git ${args.join(' ')}`)
  }
  return new MemoryCoach({
    dir, git, repo: () => '/repo', config: () => config,
    workdir: { prepare: async (commit, _signal, codeOnly) => { expect(codeOnly).toBe(true); return `/wt/${commit}` } },
    getTask: async (id) => ({ title: `任务 ${id}`, body: '## 背景\n\n说明\n\n## 进展记录\n\n- 后来发现漏了 keys' }),
    records: async () => records, fullRuns: async () => [],
    ask: async (a) => {
      asked.push(a.text([], undefined))
      const r = answer()
      return r.ok ? { ok: true, value: a.parse(r.value), usage: [] } : { ...r, usage: [] }
    },
    select: async (i): Promise<SelectResult> => {
      selected.push(i)
      const r = choose(i)
      return Array.isArray(r) ? { ok: true, raw: { tests: [{ files: r, reason: 'r' }], skipped: [] }, usage: [] } : { ok: false, ...r, usage: [] }
    },
    readMemory: () => store.read(VERIFY_MEMORY), store,
    appendEvent: async () => undefined, notifyUser: async (t) => void told.push(t),
    onChange: () => undefined, appActor: 'flagship', now: () => Date.parse('2026-12-30T12:00:00Z'), log: () => undefined
  })
}
const signal = new AbortController().signal
const content = async (): Promise<string> => (await store.read(VERIFY_MEMORY)).content

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'coach-'))
  store = new MemoryStore(dir)
  await store.update(VERIFY_MEMORY, USER_TEXT, (await store.read(VERIFY_MEMORY)).version, 'user')
  config = { enabled: true, required: [], groups: [{ name: '界面', files: ['e2e/**'], run: 'e2e {files}' }] }
  ;[told, asked, selected, gone] = [[], [], [], []]
  records = [record(1, 'TK-1')]
  propose({ add: [RULE] })
  choose = (i) => (i.memory.includes(RULE) ? [KEYS] : [MENU])
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('按漏选改 memory', () => {
  it('回放通过：加进自己那一节，告诉用户依据；输入里没有后来的结论', async () => {
    const c = coach()
    await c.addMiss(miss(records[0]))
    expect(await c.next(signal)).toBe(true)
    expect(await content()).toBe(`${USER_TEXT.trimEnd()}\n\n${(await content()).slice((await content()).indexOf(RULES_HEADING))}`)
    expect(await content()).toContain(`- ${RULE}`)
    expect(told).toEqual([expect.stringContaining('没想到弹层高度')])
    expect(told[0]).toContain('对 1 个历史问题重新选过，都能选到')
    expect((await c.view()).changes[0].unreplayed).toBeUndefined()
    for (const x of ['超出弹层', '说明', `${KEYS} › 甲`]) expect(asked[0]).toContain(x)
    expect(asked[0]).not.toContain('后来发现')
    expect(selected[0].background).not.toContain('后来发现')
    const v = await c.view()
    expect(v.misses[0].review).toMatchObject({ why: '没想到弹层高度', change: v.changes[0].id })
    expect(await c.next(signal)).toBe(false)
  })

  it('回放不通过：新 memory 还是选不到、或以前能选中的漏了，都不采用，也不打扰用户', async () => {
    choose = () => [MENU]
    const c = coach()
    await c.addMiss(miss(records[0]))
    await c.next(signal)
    records.push(record(2, 'TK-2', { outcome: 'failed', stable: [`${MENU} › 乙`] }))
    choose = () => [KEYS]
    await c.addMiss(miss(records[0]))
    await c.next(signal)
    const notes = (await c.view()).misses.map((m) => m.review?.note)
    expect(notes[1]).toContain('仍然没选到')
    expect(notes[0]).toContain('（TK-2）现在漏了')
    expect([await content(), told]).toEqual([USER_TEXT, []])
  })

  it('回放次数有上限；提交已经找不到的历史问题跳过', async () => {
    records.push(...Array.from({ length: 20 }, (_, i) => record(i + 2, `TK-${i + 2}`, { outcome: 'failed', stable: [`${KEYS} › 甲`] })))
    gone = ['head21']
    const c = coach()
    await c.addMiss(miss(records[0]))
    await c.next(signal)
    expect(selected.map((s) => s.taskId)).toEqual(['TK-1', ...Array.from({ length: MAX_REPLAYS - 1 }, (_, i) => `TK-${20 - i}`)])
    // 到上限照常采用，但要写明还有多少没回放（提交找不到的也算）
    expect((await c.view()).changes[0]).toMatchObject({ replayed: MAX_REPLAYS, unreplayed: 21 - MAX_REPLAYS })
    expect(told).toEqual([expect.stringContaining(`回放了 ${MAX_REPLAYS} 个历史问题，还有 ${21 - MAX_REPLAYS} 个没回放`)])
    expect(told[0]).not.toContain('都能选到')
  })

  it('没到上限、但有提交找不到而跳过的：同样写明', async () => {
    records.push(...[2, 3].map((n) => record(n, `TK-${n}`, { outcome: 'failed', stable: [`${KEYS} › 甲`] })))
    gone = ['head3']
    const c = coach()
    await c.addMiss(miss(records[0]))
    await c.next(signal)
    expect((await c.view()).changes[0]).toMatchObject({ replayed: 2, unreplayed: 1 })
    expect(told[0]).toContain('回放了 2 个历史问题，还有 1 个没回放')
    expect(told[0]).not.toContain('都能选到')
  })

  it('没有可复用的规律、太长、已经有了：不改', async () => {
    const c = coach()
    const review = async (add: string[]): Promise<string | undefined> => {
      propose({ add })
      await c.addMiss(miss(records[0]))
      await c.next(signal)
      return (await c.view()).misses[0].review?.note
    }
    expect(await review([])).toContain('没有可以复用')
    expect(await review(['长'.repeat(300)])).toContain('太长')
    expect([selected, told, await content()]).toEqual([[], [], USER_TEXT])
  })

  it('只能去掉自己写的规律，用户写的动不了', async () => {
    const c = coach()
    await c.addMiss(miss(records[0]))
    await c.next(signal)
    records.push(record(2, 'TK-2'))
    const better = `${RULE}，弹层样式改了也要选`
    propose({ add: [better], remove: [RULE, '用户写的'] })
    await c.addMiss(miss(records[1]))
    await c.next(signal)
    const text = await content()
    expect(text).toContain('- 用户写的')
    expect(text.split('\n').filter((l) => l.includes('快捷键列表'))).toEqual([`- ${better}`])
  })

  it('没开合并前验证时不分析；网络问题下次再试，几次都不行就写明', async () => {
    const c = coach()
    await c.addMiss(miss(records[0]))
    const cfg = config
    config = undefined
    expect(await c.next(signal)).toBe(false)
    config = cfg
    answer = () => ({ ok: false, reason: '超时', retryable: true })
    expect([await c.next(signal), await c.next(signal), await c.next(signal)]).toEqual([false, false, true])
    expect((await c.view()).misses[0].review?.note).toContain('没能分析：超时')
  })
})

describe('退回', () => {
  it('撤销那次修改，之后用户写的保留；退回过的告诉下次分析，不能重复退回', async () => {
    const c = coach()
    await c.addMiss(miss(records[0]))
    await c.next(signal)
    const cur = await store.read(VERIFY_MEMORY)
    await store.update(VERIFY_MEMORY, `${cur.content.trimEnd()}\n- 用户后来加的\n`, cur.version, 'user')
    const again = coach() // app 重启后也能退回
    const [change] = (await again.view()).changes
    await again.revert(change.id, 'user')
    expect(await content()).not.toContain(RULE)
    expect(await content()).toContain('- 用户后来加的')
    expect((await again.view()).changes[0].revertedAt).toBeDefined()
    await expect(again.revert(change.id, 'user')).rejects.toThrow('已经退回过')
    await again.addMiss(miss(records[0]))
    await again.next(signal)
    expect(asked.at(-1)).toMatch(new RegExp(`用户退回过的规律 \\w+>\\n${RULE.slice(0, 6)}`))
  })
})

it('回复格式：去掉列表符号；缺字段报错', () => {
  expect(parseProposal('好的\n{"why":"w","add":["- 甲"," 甲 "]}')).toEqual({ why: 'w', add: ['甲'], remove: [] })
  for (const bad of ['没有', '{"add":[]}', '{"why":"w","add":"x"}']) expect(() => parseProposal(bad)).toThrow()
})
