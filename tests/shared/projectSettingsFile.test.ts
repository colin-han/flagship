import { describe, expect, it } from 'vitest'
import type { ProjectConfig } from '../../src/shared/types'
import {
  SETTINGS_FILE_VERSION,
  applyProjectSettings,
  diffProjectSettings,
  formatSavedTime,
  normalizeAutoHibernate,
  parsePortableField,
  parseProjectSettings,
  repoSettingsNotice,
  serializeProjectSettings,
  settingsFileName
} from '../../src/shared/projectSettingsFile'

const session = (role: string, extra: Record<string, unknown> = {}): ProjectConfig['sessions'][number] =>
  ({ role, model: 'sonnet', cwd: 'repo', modelProvider: 'claude-official', ...extra }) as ProjectConfig['sessions'][number]

const cfg = (): ProjectConfig => ({
  slug: 'demo',
  name: 'Demo',
  repoPath: '/repo',
  mainBranch: 'main',
  goal: '目标',
  worktreeRoot: '/wt',
  releaseBranch: 'rel',
  themeColor: '#112233',
  icon: { kind: 'library', name: 'rocket', color: '#445566' },
  worktreeSetup: { command: './scripts/bootstrap.sh', timeoutSec: 600 },
  extraPrompts: { common: '公共提示' },
  autoHibernate: { enabled: true, idleMin: 15 },
  modelProfile: 'fast',
  artifactDir: 'docs/artifacts',
  // 本机字段：不应出现在序列化结果里
  archived: true,
  nextWorkerId: 7,
  setupAssistantSession: 'setup-x-1',
  sessions: [
    session('triage'),
    { ...session('worker-1', { displayName: '一号', tier: 'M', contextLimit: 300_000, profileSlot: 'worker-middle', kind: 'worker' }), workerId: 3, disabled: { since: '2026-01-01T00:00:00.000Z' } },
    session('monitor-x', { kind: 'monitor', cwd: 'integration' })
  ]
})

describe('settingsFileName', () => {
  it('分支名里的 / 换成 _，其余原样', () => {
    expect(settingsFileName('main')).toBe('.flagship/settings-main.json')
    expect(settingsFileName('release/x')).toBe('.flagship/settings-release_x.json')
    expect(settingsFileName('a/b/c')).toBe('.flagship/settings-a_b_c.json')
  })
})

describe('serializeProjectSettings', () => {
  it('只含可移植字段，键顺序稳定，不出现本机字段与敏感结构', () => {
    const text = serializeProjectSettings(cfg(), () => new Date('2026-12-14T12:00:00.000Z'))
    const parsed = JSON.parse(text) as Record<string, unknown>
    expect(parsed.version).toBe(SETTINGS_FILE_VERSION)
    expect(parsed.savedAt).toBe('2026-12-14T12:00:00.000Z')
    const s = parsed.settings as Record<string, unknown>
    // 可移植字段都在
    for (const k of ['name', 'goal', 'releaseBranch', 'icon', 'themeColor', 'worktreeSetup', 'extraPrompts', 'autoHibernate', 'modelProfile', 'artifactDir', 'sessions']) {
      expect(s, `缺少字段 ${k}`).toHaveProperty(k)
    }
    // 本机字段不出现（含值与键名）
    const text2 = text
    for (const banned of ['slug', 'repoPath', 'worktreeRoot', 'mainBranch', 'archived', 'nextWorkerId', 'setupAssistantSession', '/repo', '/wt', 'ANTHROPIC', 'secret']) {
      expect(text2.includes(banned), `序列化结果不应包含 "${banned}"`).toBe(false)
    }
    // 会话只带可移植字段：workerId / disabled 不出现
    const sessions = s.sessions as Record<string, unknown>[]
    expect(sessions.find((x) => x.role === 'worker-1')).toEqual({ role: 'worker-1', model: 'sonnet', modelProvider: 'claude-official', cwd: 'repo', kind: 'worker', tier: 'M', profileSlot: 'worker-middle', contextLimit: 300000, displayName: '一号' })
    expect(text).toBe(serializeProjectSettings(cfg(), () => new Date('2026-12-14T12:00:00.000Z'))) // 同输入同输出（键顺序稳定）
    // 键顺序：settings 的键按固定顺序出现
    const order = Object.keys(s)
    expect(order.indexOf('name')).toBeLessThan(order.indexOf('goal'))
    expect(order.indexOf('goal')).toBeLessThan(order.indexOf('sessions'))
  })
})

describe('applyProjectSettings', () => {
  it('整份覆盖可移植字段，本机字段与会话的本机状态保持原值', () => {
    const file = parseProjectSettings(serializeProjectSettings(cfg(), () => new Date('2026-12-14T12:00:00.000Z')))
    const local = { ...cfg(), name: '本地名', goal: '本地目标', slug: 'other', repoPath: '/other', mainBranch: 'develop', nextWorkerId: 9 }
    const next = applyProjectSettings(local, file)
    expect(next.name).toBe('Demo')
    expect(next.goal).toBe('目标')
    expect(next.slug).toBe('other')
    expect(next.repoPath).toBe('/other')
    expect(next.mainBranch).toBe('develop')
    expect(next.nextWorkerId).toBe(9)
    expect(next.archived).toBe(true)
    // 会话按 role 对齐：本机的 workerId / disabled 保留
    const w1 = next.sessions.find((x) => x.role === 'worker-1')
    expect(w1?.tier).toBe('M')
    expect(w1?.workerId).toBe(3)
    expect(w1?.disabled).toEqual({ since: '2026-01-01T00:00:00.000Z' })
  })

  it('文件里缺的可移植字段会被清除（整份覆盖）', () => {
    const file = parseProjectSettings(serializeProjectSettings(cfg(), () => new Date('2026-12-14T12:00:00.000Z')))
    const minimal = parseProjectSettings(
      JSON.stringify({ version: 1, savedAt: '2026-12-14T12:00:00.000Z', settings: { name: 'N', goal: 'G', sessions: [{ role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'claude-official' }] } })
    )
    const local = cfg()
    const next = applyProjectSettings(local, minimal)
    expect(next.name).toBe('N')
    expect(next.themeColor).toBeUndefined()
    expect(next.modelProfile).toBeUndefined()
    expect(next.worktreeSetup).toBeUndefined()
    expect(next.artifactDir).toBeUndefined()
    expect(file.settings.sessions.length).toBeGreaterThan(0) // file 本身可用（防上面构造笔误）
  })
})

describe('parseProjectSettings 的错误处理', () => {
  it('JSON 不合法时报错', () => {
    expect(() => parseProjectSettings('{oops')).toThrow()
  })
  it('未知 version 报错', () => {
    const bad = JSON.stringify({ version: 2, savedAt: '2026-12-14T12:00:00.000Z', settings: { name: 'N', goal: 'G', sessions: [] } })
    expect(() => parseProjectSettings(bad)).toThrow(/版本/)
  })
  it('必填字段缺失报错：name / goal / sessions', () => {
    const base = { version: 1, savedAt: '2026-12-14T12:00:00.000Z' }
    expect(() => parseProjectSettings(JSON.stringify({ ...base, settings: { goal: 'G', sessions: [] } }))).toThrow(/name/)
    expect(() => parseProjectSettings(JSON.stringify({ ...base, settings: { name: 'N', sessions: [] } }))).toThrow(/goal/)
    expect(() => parseProjectSettings(JSON.stringify({ ...base, settings: { name: 'N', goal: 'G' } }))).toThrow(/sessions/)
  })
  it('会话缺 role / model 报错；未知顶层字段报错', () => {
    const base = { version: 1, savedAt: '2026-12-14T12:00:00.000Z' }
    expect(() => parseProjectSettings(JSON.stringify({ ...base, settings: { name: 'N', goal: 'G', sessions: [{ model: 'sonnet', cwd: 'repo', modelProvider: 'claude-official' }] } }))).toThrow(/role/)
    expect(() => parseProjectSettings(JSON.stringify({ ...base, settings: { name: 'N', goal: 'G', sessions: [], repoPath: '/x' } }))).toThrow(/repoPath/)
    expect(() => parseProjectSettings(JSON.stringify({ version: 1, savedAt: '2026-12-14T12:00:00.000Z', extra: 1, settings: { name: 'N', goal: 'G', sessions: [] } }))).toThrow(/extra/)
  })
})

describe('diffProjectSettings', () => {
  it('字段级差异：改动 / 新增 / 删除，会话按 role 对齐', () => {
    const file = parseProjectSettings(serializeProjectSettings(cfg(), () => new Date('2026-12-14T12:00:00.000Z')))
    const local = cfg()
    local.name = '改过的名'
    local.goal = '目标' // 相同 → 无差异
    delete local.themeColor // 文件里有、本地没有 → changed
    local.extraPrompts = undefined // 同上
    local.sessions = local.sessions.filter((s) => s.role !== 'monitor-x') // 文件里有、本地没有 → added（应用会加上）
    const diff = diffProjectSettings(local, file)
    const paths = diff.map((d) => `${d.kind}:${d.path}`)
    expect(paths).toContain('changed:name')
    expect(paths).toContain('changed:themeColor')
    expect(paths).toContain('changed:extraPrompts')
    expect(paths).toContain('added:sessions[monitor-x]')
    expect(paths).not.toContain('changed:goal')
    // 文件里没有、本地有的字段也是差异
    local.artifactDir = 'only-local'
    expect(diffProjectSettings(local, file).map((d) => `${d.kind}:${d.path}`)).toContain('changed:artifactDir')
  })
  it('完全一致时返回空数组', () => {
    const file = parseProjectSettings(serializeProjectSettings(cfg(), () => new Date('2026-12-14T12:00:00.000Z')))
    expect(diffProjectSettings(cfg(), file)).toEqual([])
  })
})

describe('新建项目预填用到的共享函数（TK-23）', () => {
  it('项目目标是选填的：空字符串 / 空白串能解析，字段缺失才报错', () => {
    const base = { version: 1, savedAt: '2026-12-10T10:02:00.000Z' }
    const sessions = [{ role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'claude-official' }]
    expect(parseProjectSettings(JSON.stringify({ ...base, settings: { name: 'N', goal: '', sessions } })).settings.goal).toBe('')
    expect(parseProjectSettings(JSON.stringify({ ...base, settings: { name: 'N', goal: '   ', sessions } })).settings.goal).toBe('')
    expect(() => parseProjectSettings(JSON.stringify({ ...base, settings: { name: 'N', sessions } }))).toThrow(/goal/)
    expect(() => parseProjectSettings(JSON.stringify({ ...base, settings: { name: 'N', goal: 5, sessions } }))).toThrow(/goal/)
    // 新建项目没填目标 → 保存到仓库 → 再读回来
    const empty = cfg()
    empty.goal = ''
    const text = serializeProjectSettings(empty, () => new Date('2026-12-10T10:02:00.000Z'))
    expect(parseProjectSettings(text).settings.goal).toBe('')
  })

  it('parsePortableField：与设置文件同一套规则校验并规整；不合法 / 为空报中文原因（不带「设置文件不合法」前缀）', () => {
    expect(parsePortableField('themeColor', '#1A2B3C')).toBe('#1A2B3C')
    expect(parsePortableField('artifactDir', ' docs/artifacts ')).toBe('docs/artifacts')
    expect(parsePortableField('extraPrompts', { common: '全局提示', worker: '' })).toEqual({ common: '全局提示' }) // 空白值的键丢弃
    expect(parsePortableField('autoHibernate', { enabled: false })).toEqual({ enabled: false })
    expect(parsePortableField('sessions', [{ role: 'worker-9', model: 'sonnet', cwd: 'worktree', modelProvider: 'p', tier: 'H' }])).toEqual([{ role: 'worker-9', model: 'sonnet', cwd: 'worktree', modelProvider: 'p', tier: 'H' }])
    expect(() => parsePortableField('themeColor', 'red')).toThrow(/#rrggbb/)
    expect(() => parsePortableField('artifactDir', '../outside')).toThrow()
    expect(() => parsePortableField('extraPrompts', { bad_key: 'x' })).toThrow(/附加提示词/)
    expect(() => parsePortableField('sessions', [{ role: 'x', model: 'sonnet' }])).toThrow(/sessions\[0\]\.modelProvider/)
    expect(() => parsePortableField('extraPrompts', {})).toThrow(/settings\.extraPrompts 不能为空/)
    expect(() => parsePortableField('autoHibernate', { idleMin: 0 })).toThrow(/自动休眠不能为空/)
    expect(() => parsePortableField('sessions', [])).toThrow(/sessions 缺失或为空/)
    try {
      parsePortableField('extraPrompts', { bad_key: 'x' })
    } catch (e) {
      expect((e as Error).message).toMatch(/^settings\.extraPrompts：附加提示词的键 bad_key 不合法/)
    }
  })

  it('normalizeAutoHibernate：只认 enabled / idleMin，其余字段或不合法的值返回 undefined', () => {
    expect(normalizeAutoHibernate({ idleMin: 30 })).toEqual({ idleMin: 30 })
    expect(normalizeAutoHibernate({})).toEqual({})
    expect(normalizeAutoHibernate({ enabled: true, idleMin: 1440 })).toEqual({ enabled: true, idleMin: 1440 })
    for (const bad of [null, [], 'x', { enabled: 'yes' }, { idleMin: 1.5 }, { idleMin: 1441 }, { enabled: true, other: 1 }]) expect(normalizeAutoHibernate(bad)).toBeUndefined()
  })

  it('来源提示：已从仓库的 <路径> 读取项目设置（保存于 本地时间）', () => {
    const iso = new Date(2026, 11, 10, 18, 2).toISOString()
    expect(repoSettingsNotice('.flagship/settings-develop.json', iso)).toBe('已从仓库的 .flagship/settings-develop.json 读取项目设置（保存于 2026-12-10 18:02）')
    expect(formatSavedTime(iso, new Date(2026, 0, 3, 7, 5))).toBe('2026-01-03 07:05')
  })
})
