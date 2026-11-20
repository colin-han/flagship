/**
 * 新建项目预检（TK-210，E2）：纯函数。主进程收集事实（thin IO），这里把事实翻成逐项的
 * ✓ / ⚠ / ✗ 与修复建议；createProject 的最后一道校验也用这里的措辞。
 */

export type PreflightLevel = 'ok' | 'warn' | 'error'
export type PreflightFixId = 'createMainBranch' | 'createReleaseBranch' | 'gitignore' | 'claudeMd'

export interface PreflightFix {
  id: PreflightFixId
  /** 勾选框文案 */
  label: string
  /** 将要做的具体改动（逐条列给用户确认） */
  changes: string[]
  /** 创建分支时的基线（可由用户改选） */
  base?: string
}

export interface PreflightItem {
  id: 'repo' | 'commits' | 'clean' | 'mainBranch' | 'releaseBranch' | 'gitignore' | 'claudeMd' | 'duplicate' | 'trust' | 'claude'
  level: PreflightLevel
  title: string
  /** 修复建议 / 补充说明 */
  detail?: string
  fix?: PreflightFix
  /** 主工作分支不存在时，可改选的已有分支 */
  alternatives?: string[]
}

export interface PreflightInput {
  repoPath: string
  mainBranch: string
  releaseBranch?: string
  worktreeRoot: string
}

/** 主进程收集的原始事实。 */
export interface PreflightFacts {
  pathExists: boolean
  isRepo: boolean
  hasCommits: boolean
  /** 工作区未提交 / 未跟踪的条目数 */
  dirtyCount: number
  currentBranch?: string
  /** 本地分支 */
  branches: string[]
  /** .gitignore 内容；undefined = 没有这个文件 */
  gitignoreText?: string
  /** worktree 根目录若在仓库内，相对仓库根的路径（否则 undefined） */
  worktreeRootInRepo?: string
  hasClaudeMd: boolean
  /** 已使用同一仓库路径的其他 Flagship 项目 */
  usedBy: Array<{ slug: string; name: string }>
  claude: { available: boolean; loggedIn?: boolean; detail?: string }
  /** 仓库是否已被 Claude Code 信任（只读检查 ~/.claude.json，TK-248）；undefined = 没检查（不是仓库等） */
  trust?: { ok: boolean; detail?: string }
}

/** 与 createProject 校验共用的措辞（含修复建议）。 */
export function notRepoMessage(repoPath: string): string {
  return `${repoPath} 不是 git 仓库。建议：在该目录运行 git init 并做一次提交，或改选已有的仓库`
}
export function noCommitsMessage(repoPath: string): string {
  return `仓库 ${repoPath} 还没有任何提交。建议：先提交一次（例如 git commit --allow-empty -m init）`
}
export function branchMissingMessage(repoPath: string, branch: string): string {
  return `仓库 ${repoPath} 中不存在分支 ${branch}。建议：从当前分支创建它，或改选一个已有分支`
}

/** Flagship 需要忽略的条目：密钥文件，以及在仓库内的 worktree 根目录。 */
export function wantedIgnoreEntries(worktreeRootInRepo?: string): string[] {
  return ['.env.local', ...(worktreeRootInRepo ? [`${worktreeRootInRepo.replace(/\/+$/, '')}/`] : [])]
}

const normIgnore = (l: string): string => l.trim().replace(/^\/+/, '').replace(/\/+$/, '')

/** .gitignore 里还缺哪些条目（按行精确匹配，忽略首尾斜杠差异）。 */
export function missingIgnoreEntries(text: string | undefined, wanted: string[]): string[] {
  const have = new Set((text ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#')).map(normIgnore))
  return wanted.filter((w) => !have.has(normIgnore(w)))
}

/** 追加条目后的 .gitignore 全文（保留原内容，缺末尾换行时先补）。 */
export function appendIgnoreEntries(text: string | undefined, entries: string[]): string {
  const base = text ?? ''
  const sep = base === '' || base.endsWith('\n') ? '' : '\n'
  return `${base}${sep}${entries.join('\n')}\n`
}

/** 最小 CLAUDE.md 模板：只写文件，不提交。 */
export function claudeMdTemplate(name: string): string {
  return `# ${name} 仓库约定

> 由 Flagship 生成的最小模板，请按项目实际情况补充。agent 会读取这个文件。

## 构建与检查

- 安装依赖：（填写）
- 提交前必须通过的检查（lint / 类型检查 / 测试）：（填写）

## 约定

- 代码风格与目录约定：（填写）
- 禁止事项（例如不改某些目录、不提交密钥）：（填写）
`
}

function pickBase(facts: PreflightFacts): string | undefined {
  if (facts.currentBranch && facts.branches.includes(facts.currentBranch)) return facts.currentBranch
  return facts.branches[0]
}

/** 事实 → 预检项（顺序即界面顺序）。 */
export function evaluatePreflight(facts: PreflightFacts, input: PreflightInput): PreflightItem[] {
  const items: PreflightItem[] = []
  if (!facts.pathExists || !facts.isRepo) {
    items.push({ id: 'repo', level: 'error', title: facts.pathExists ? '不是 git 仓库' : '路径不存在', detail: notRepoMessage(input.repoPath) })
    return [...items, claudeItem(facts)]
  }
  items.push({ id: 'repo', level: 'ok', title: 'git 仓库' })
  if (!facts.hasCommits) {
    items.push({ id: 'commits', level: 'error', title: '没有任何提交', detail: noCommitsMessage(input.repoPath) })
  } else {
    items.push({ id: 'commits', level: 'ok', title: '已有提交' })
    items.push(
      facts.dirtyCount > 0
        ? { id: 'clean', level: 'warn', title: `工作区不干净（${facts.dirtyCount} 项未提交）`, detail: '只是警告，不阻止创建；agent 的 worktree 不受影响，但集成目录建议保持干净' }
        : { id: 'clean', level: 'ok', title: '工作区干净' }
    )
    items.push(branchItem(facts, 'mainBranch', input.mainBranch, '主工作分支', false))
    const rel = input.releaseBranch?.trim()
    if (rel && rel !== input.mainBranch) items.push(branchItem(facts, 'releaseBranch', rel, '发布分支', true))
  }
  const wanted = wantedIgnoreEntries(facts.worktreeRootInRepo)
  const missing = missingIgnoreEntries(facts.gitignoreText, wanted)
  items.push(
    missing.length === 0
      ? { id: 'gitignore', level: 'ok', title: '.gitignore 已覆盖 Flagship 需要的条目' }
      : {
          id: 'gitignore',
          level: 'warn',
          title: `.gitignore 缺少 ${missing.join('、')}`,
          detail: facts.gitignoreText === undefined ? '仓库里没有 .gitignore，将新建' : undefined,
          fix: { id: 'gitignore', label: '补全 .gitignore', changes: [`${facts.gitignoreText === undefined ? '新建' : '追加到'} .gitignore：${missing.join('、')}`] }
        }
  )
  items.push(
    facts.hasClaudeMd
      ? { id: 'claudeMd', level: 'ok', title: '根目录有 CLAUDE.md' }
      : {
          id: 'claudeMd',
          level: 'warn',
          title: '根目录没有 CLAUDE.md',
          detail: 'agent 会缺少仓库约定（构建、检查、禁止事项）',
          fix: { id: 'claudeMd', label: '生成最小 CLAUDE.md 模板', changes: [`在仓库根目录新建 CLAUDE.md（最小模板，仅写文件，不提交；请自行补充并决定是否提交）`] }
        }
  )
  if (facts.usedBy.length > 0) {
    items.push({
      id: 'duplicate',
      level: 'warn',
      title: `该仓库已被项目 ${facts.usedBy.map((p) => p.name || p.slug).join('、')} 使用`,
      detail: '同一仓库建多个项目时，任务分支名可能冲突、worktree 目录也要错开；确认是有意为之再继续'
    })
  }
  if (facts.trust) {
    // 创建项目时会做同样的检查（createProject → ensureTrusted），这里提前告诉用户，而不是点了创建才报错
    items.push(
      facts.trust.ok
        ? { id: 'trust', level: 'ok', title: '仓库已被 Claude Code 信任' }
        : { id: 'trust', level: 'error', title: '仓库尚未被 Claude Code 信任', detail: facts.trust.detail ?? '请在仓库目录运行一次 claude 并接受信任提示，然后重新检查' }
    )
  }
  items.push(claudeItem(facts))
  return items
}

function branchItem(facts: PreflightFacts, id: 'mainBranch' | 'releaseBranch', branch: string, label: string, optional: boolean): PreflightItem {
  if (facts.branches.includes(branch)) return { id, level: 'ok', title: `${label} ${branch} 存在` }
  const base = pickBase(facts)
  const fixId: PreflightFixId = id === 'mainBranch' ? 'createMainBranch' : 'createReleaseBranch'
  return {
    id,
    level: optional ? 'warn' : 'error',
    title: `${label} ${branch} 不存在`,
    detail: '可从已有分支创建它（默认从当前分支），或改选一个已有分支',
    alternatives: facts.branches,
    ...(base
      ? { fix: { id: fixId, label: `创建 ${branch}`, base, changes: [`从 ${base} 创建分支 ${branch}（只建分支，不检出、不推送）`] } }
      : {})
  }
}

function claudeItem(facts: PreflightFacts): PreflightItem {
  if (!facts.claude.available) return { id: 'claude', level: 'error', title: '找不到 claude CLI', detail: facts.claude.detail ?? '请安装 Claude Code，或在设置中指定 claudePath' }
  if (facts.claude.loggedIn === false) return { id: 'claude', level: 'error', title: 'claude 未登录或凭据无效', detail: facts.claude.detail ?? '请先运行 claude 登录' }
  return { id: 'claude', level: 'ok', title: facts.claude.loggedIn === undefined ? 'claude CLI 可用' : 'claude CLI 可用且已登录' }
}

/** 是否存在会阻止创建的错误项。 */
export function hasBlockingError(items: PreflightItem[]): boolean {
  return items.some((i) => i.level === 'error')
}
