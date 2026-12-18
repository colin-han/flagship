import { describe, expect, it } from 'vitest'
import {
  appendIgnoreEntries,
  baseBranchAsk,
  baseMissingMessage,
  evaluatePreflight,
  hasBlockingError,
  missingIgnoreEntries,
  suggestBaseBranch,
  wantedIgnoreEntries,
  type PreflightFacts,
  type PreflightInput
} from '../../src/shared/projectPreflight'

const input: PreflightInput = { repoPath: '/r', mainBranch: 'develop', worktreeRoot: '/r-worktrees' }
const good: PreflightFacts = {
  pathExists: true,
  isRepo: true,
  hasCommits: true,
  dirtyCount: 0,
  currentBranch: 'main',
  branches: ['main', 'develop'],
  gitignoreText: '.env.local\n',
  hasClaudeMd: true,
  usedBy: [],
  claude: { available: true, providers: [{ name: 'claude-official', ok: true }] }
}
const byId = (f: PreflightFacts, i: PreflightInput = input): Record<string, ReturnType<typeof evaluatePreflight>[number]> =>
  Object.fromEntries(evaluatePreflight(f, i).map((x) => [x.id, x]))

describe('evaluatePreflight', () => {
  it('仓库目录必须直接包含 .git 目录：.git 是文件（worktree / 子模块）→ ✗ 并提示改选主仓库；是目录 → ✓（TK-481 / D-70）', () => {
    const wt = byId({ ...good, gitIsFile: true })
    expect(wt.repo?.level).toBe('error')
    expect(wt.repo?.title).toMatch(/worktree/)
    expect(wt.repo?.detail).toMatch(/主仓库/)
    expect(wt.commits).toBeUndefined()
    expect(hasBlockingError(evaluatePreflight({ ...good, gitIsFile: true }, input))).toBe(true)
    expect(byId({ ...good, gitIsFile: false }).repo?.level).toBe('ok')
    expect(byId(good).repo?.level).toBe('ok')
  })

  it('Claude Code 信任（TK-248）：未信任 → ✗ 阻止创建并给出提示；已信任 → ✓；没检查 → 不显示', () => {
    const bad = byId({ ...good, trust: { ok: false, detail: '仓库 /r 尚未被 Claude Code 信任：请在 /r 运行一次 `claude`' } })
    expect(bad.trust).toMatchObject({ level: 'error', title: '仓库尚未被 Claude Code 信任' })
    expect(bad.trust.detail).toContain('运行一次 `claude`')
    expect(hasBlockingError(evaluatePreflight({ ...good, trust: { ok: false } }, input))).toBe(true)
    expect(byId({ ...good, trust: { ok: true } }).trust.level).toBe('ok')
    expect(byId(good).trust).toBeUndefined()
  })

  it('全部满足：没有 ✗ / ⚠', () => {
    const items = evaluatePreflight(good, input)
    expect(items.every((i) => i.level === 'ok')).toBe(true)
    expect(hasBlockingError(items)).toBe(false)
  })

  it('不是仓库 / 路径不存在：✗ 并带修复建议，不再检查其余项', () => {
    const a = evaluatePreflight({ ...good, isRepo: false }, input)
    expect(a.find((i) => i.id === 'repo')).toMatchObject({ level: 'error' })
    expect(a.find((i) => i.id === 'repo')?.detail).toContain('git init')
    expect(a.some((i) => i.id === 'mainBranch')).toBe(false)
    expect(byId({ ...good, pathExists: false, isRepo: false }).repo?.title).toBe('路径不存在')
  })

  it('没有提交：✗', () => {
    expect(byId({ ...good, hasCommits: false }).commits).toMatchObject({ level: 'error' })
  })

  it('工作区不干净只是警告，不阻止', () => {
    const items = evaluatePreflight({ ...good, dirtyCount: 3 }, input)
    expect(items.find((i) => i.id === 'clean')).toMatchObject({ level: 'warn' })
    expect(hasBlockingError(items)).toBe(false)
  })

  it('主工作分支不存在：✗，提供从当前分支创建与改选已有分支', () => {
    const m = byId({ ...good, branches: ['main', 'dev2'] }).mainBranch
    expect(m.level).toBe('error')
    expect(m.fix).toMatchObject({ id: 'createMainBranch', base: 'main' })
    expect(m.fix?.changes[0]).toContain('从 main 创建分支 develop')
    expect(m.alternatives).toEqual(['main', 'dev2'])
  })

  it('发布分支不存在只是警告；与主工作分支相同或为空时不检查', () => {
    expect(byId(good, { ...input, releaseBranch: 'release' }).releaseBranch).toMatchObject({ level: 'warn', fix: { id: 'createReleaseBranch' } })
    expect(byId(good, { ...input, releaseBranch: 'develop' }).releaseBranch).toBeUndefined()
    expect(byId(good).releaseBranch).toBeUndefined()
  })

  it('.gitignore 缺条目：⚠ + 修复；worktree 根在仓库内时要求忽略它；没有文件时说明将新建', () => {
    const g = byId({ ...good, gitignoreText: 'node_modules\n', worktreeRootInRepo: '.wt' }).gitignore
    expect(g.level).toBe('warn')
    expect(g.fix?.changes[0]).toContain('.env.local')
    expect(g.fix?.changes[0]).toContain('.wt/')
    const none = byId({ ...good, gitignoreText: undefined }).gitignore
    expect(none.detail).toContain('将新建')
  })

  it('没有 CLAUDE.md：⚠ + 生成模板；已被其他项目使用：⚠', () => {
    expect(byId({ ...good, hasClaudeMd: false }).claudeMd.fix?.id).toBe('claudeMd')
    const d = byId({ ...good, usedBy: [{ slug: 'x', name: 'X' }] }).duplicate
    expect(d.level).toBe('warn')
    expect(d.title).toContain('X')
  })

  it('claude 不可用 / 凭据无效：✗', () => {
    expect(byId({ ...good, claude: { available: false } }).claude).toMatchObject({ level: 'error', title: '找不到 claude CLI' })
    const bad = byId({ ...good, claude: { available: true, providers: [{ name: 'glm', ok: false, detail: '退出码 1：403 Request not allowed' }] } }).claude
    expect(bad).toMatchObject({ level: 'error' })
    expect(bad.title).toContain('glm')
    expect(bad.detail).toContain('退出码 1：403 Request not allowed')
  })

  it('claude 按 Profile 实际用到的 provider 逐个探测：全部有效 ✓ 并列出 provider；只探测 GLM 时不要求 claude-official', () => {
    expect(byId({ ...good, claude: { available: true, providers: [{ name: 'glm', ok: true }] } }).claude).toMatchObject({ level: 'ok' })
    expect(byId({ ...good, claude: { available: true, providers: [{ name: 'glm', ok: true }] } }).claude.title).toContain('glm')
    expect(byId({ ...good, claude: { available: true, providers: [{ name: 'claude-official', ok: true }, { name: 'glm', ok: true }] } }).claude).toMatchObject({ level: 'ok' })
    // 多个 provider 里有一个无效：✗，只列无效的那个及原因
    const mixed = byId({ ...good, claude: { available: true, providers: [{ name: 'claude-official', ok: false, detail: '退出码 1：Invalid API key' }, { name: 'glm', ok: true }] } }).claude
    expect(mixed).toMatchObject({ level: 'error' })
    expect(mixed.title).toContain('claude-official')
    expect(mixed.title).not.toContain('glm')
    expect(mixed.detail).toContain('Invalid API key')
  })

  it('claude 可用但没有按 provider 探测的结果：✓ 只说 CLI 可用', () => {
    expect(byId({ ...good, claude: { available: true, providers: [] } }).claude).toMatchObject({ level: 'ok', title: 'claude CLI 可用' })
  })

  it('"没有 develop、没有 CLAUDE.md、.gitignore 不完整"的仓库：三项都列出且都可修复', () => {
    const items = evaluatePreflight({ ...good, branches: ['main'], hasClaudeMd: false, gitignoreText: undefined }, input)
    expect(items.filter((i) => i.fix).map((i) => i.fix?.id).sort()).toEqual(['claudeMd', 'createMainBranch', 'gitignore'])
  })
})

describe('.gitignore 工具', () => {
  it('missingIgnoreEntries 忽略首尾斜杠与注释', () => {
    expect(missingIgnoreEntries('/.env.local\n# x\n.wt\n', ['.env.local', '.wt/'])).toEqual([])
    expect(missingIgnoreEntries(undefined, ['.env.local'])).toEqual(['.env.local'])
  })
  it('appendIgnoreEntries 保留原内容并补换行', () => {
    expect(appendIgnoreEntries('a', ['b'])).toBe('a\nb\n')
    expect(appendIgnoreEntries('a\n', ['b'])).toBe('a\nb\n')
    expect(appendIgnoreEntries(undefined, ['b'])).toBe('b\n')
  })
  it('wantedIgnoreEntries', () => {
    expect(wantedIgnoreEntries()).toEqual(['.env.local'])
    expect(wantedIgnoreEntries('.wt/')).toEqual(['.env.local', '.wt/'])
  })
})

describe('suggestBaseBranch（TK-519，用户 #22191：develop → main → master）', () => {
  it('develop 和 main 都有 → develop；只有 main 和 master → main；只有 master → master', () => {
    expect(suggestBaseBranch({ branches: ['feature/demo', 'main', 'master', 'develop'], current: 'main' })).toBe('develop')
    expect(suggestBaseBranch({ branches: ['master', 'main', 'feature/demo'], current: 'master' })).toBe('main')
    expect(suggestBaseBranch({ branches: ['master', 'feature/demo'] })).toBe('master')
  })
  it('三者都没有 → 当前分支；游离 HEAD 但有别的分支 → 列表第一个；一个分支都没有 → undefined', () => {
    expect(suggestBaseBranch({ branches: ['feature/demo', 'zeta'], current: 'zeta' })).toBe('zeta')
    expect(suggestBaseBranch({ branches: ['feature/demo', 'zeta'] })).toBe('feature/demo')
    expect(suggestBaseBranch({ branches: [] })).toBeUndefined()
  })
})

describe('基线分支提示文案（TK-519）', () => {
  it('BASE_MISSING 提示列出可选分支；没有本地分支时提示从 HEAD 创建', () => {
    expect(baseMissingMessage('feature/demo', 'main', ['master', 'develop'])).toBe('无法创建分支 feature/demo：基线分支 main 不存在，可选：master、develop')
    expect(baseMissingMessage('feature/demo', 'main', [])).toContain('当前 HEAD 提交')
  })
  it('setup 助手话术带可选分支与建议基线', () => {
    expect(baseBranchAsk(['master', 'develop'], 'master')).toContain('master、develop，建议从 master 创建')
    expect(baseBranchAsk([], undefined)).toContain('createMainBranchFrom=HEAD')
  })
})
