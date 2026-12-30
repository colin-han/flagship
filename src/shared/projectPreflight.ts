/**
 * 新建项目预检（TK-210，E2）：纯函数。主进程收集事实（thin IO），这里把事实翻成逐项的
 * ✓ / ⚠ / ✗ 与修复建议；createProject 的最后一道校验也用这里的措辞。
 */

export type PreflightLevel = 'ok' | 'warn' | 'error'
export type PreflightFixId = 'initRepo' | 'initialCommit' | 'createMainBranch' | 'createReleaseBranch' | 'gitignore' | 'claudeMd'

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
  /** 项目引用的模型 Profile：预检据此决定探测哪些 modelProvider（缺省 = 未引用，全部回退） */
  modelProfile?: string
}

/** 某个 modelProvider 的凭据探测结果（`claude -p ping`，按该 provider 的环境）。 */
export interface PreflightProviderProbe {
  name: string
  ok: boolean
  detail?: string
}

/** 主进程收集的原始事实。 */
export interface PreflightFacts {
  pathExists: boolean
  isRepo: boolean
  /** 仓库根的 `.git` 是文件而不是目录（linked worktree / submodule）：「仓库目录」必须直接包含 .git 目录（D-70 / TK-481） */
  gitIsFile?: boolean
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
  /** available = false 表示找不到 claude CLI（detail 为原因）；否则 providers 是按 modelProfile 实际用到的 modelProvider 逐个探测的结果 */
  claude: { available: boolean; detail?: string; providers?: PreflightProviderProbe[] }
  /** 仓库是否已被 Claude Code 信任（只读检查 ~/.claude.json，TK-248）；undefined = 没检查（不是仓库等） */
  trust?: { ok: boolean; detail?: string }
}

/** 与 createProject 校验共用的措辞（含修复建议）。 */
export function notRepoMessage(repoPath: string): string {
  return `${repoPath} 不是 git 仓库。建议：在该目录运行 git init 并做一次提交，或改选已有的仓库`
}
export function worktreeRepoMessage(repoPath: string): string {
  return `${repoPath} 的 .git 是文件，说明它是 git worktree（或子模块），不是主仓库。建议：改选主仓库目录（直接包含 .git 目录的那个）`
}
/** 初始空提交的提交信息（TK-402）。 */
export const INITIAL_COMMIT_MESSAGE = 'chore: 初始化仓库'
/** 补全 .gitignore / CLAUDE.md 后自动提交的提交信息（TK-403）。 */
export const COMPLETION_COMMIT_MESSAGE = 'chore: 补全 .gitignore / CLAUDE.md（Flagship 新建项目）'
export function noCommitsMessage(repoPath: string): string {
  return `仓库 ${repoPath} 还没有任何提交。建议：先提交一次（例如 git commit --allow-empty -m init）`
}
/** 主工作分支不存在、需要新建时，「从哪个分支创建」的候选（TK-519）。 */
export interface BaseBranchOptions {
  /** 本地分支列表 */
  branches: string[]
  /** 建议基线；没有本地分支（游离 HEAD）时为 undefined，此时从当前 HEAD 提交创建（{@link HEAD_BASE}） */
  suggested?: string
}

/** 「当前 HEAD 提交」作基线：仓库没有任何本地分支（游离 HEAD）时的唯一选择。 */
export const HEAD_BASE = 'HEAD'

/**
 * 建议基线（用户 #22191）：依次取 develop → main → master 里第一个存在的本地分支；都不存在时退回当前 HEAD 所在分支；
 * 游离 HEAD 但有其他分支时取列表第一个；一个分支都没有返回 undefined（从当前 HEAD 提交创建）。不再参考 origin/HEAD。
 */
export function suggestBaseBranch(o: { branches: readonly string[]; current?: string }): string | undefined {
  const have = new Set(o.branches)
  for (const c of ['develop', 'main', 'master']) if (have.has(c)) return c
  if (o.current !== undefined && have.has(o.current)) return o.current
  return o.branches[0]
}

/** setup 助手问用户「从哪个分支创建主工作分支」的话术（带可选分支与建议基线，TK-519）。 */
export function baseBranchAsk(branches: readonly string[] | undefined, suggested: string | undefined): string {
  if (!branches || branches.length === 0) return `仓库没有本地分支，可从当前 HEAD 提交创建（createMainBranchFrom=${HEAD_BASE}）。请问用户是否创建？`
  return `仓库的本地分支：${branches.join('、')}${suggested !== undefined ? `，建议从 ${suggested} 创建` : ''}。请问用户从哪个分支创建（可改选其他分支）？`
}

/** 基线分支不存在时的可操作提示（列出可选分支）。 */
export function baseMissingMessage(branch: string, base: string, branches: readonly string[]): string {
  const hint = branches.length > 0 ? `可选：${branches.join('、')}` : '仓库没有本地分支，可从当前 HEAD 提交创建'
  return `无法创建分支 ${branch}：基线分支 ${base} 不存在，${hint}`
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

/** 最小 CLAUDE.md 模板。 */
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
    const initBranch = input.mainBranch.trim() || 'main'
    items.push({
      id: 'repo',
      level: 'error',
      title: facts.pathExists ? '不是 git 仓库' : '路径不存在',
      detail: notRepoMessage(input.repoPath),
      // 目录存在但不是仓库：可一键初始化（路径不存在不提供，避免建出用户手滑输错的目录）
      ...(facts.pathExists
        ? {
            fix: {
              id: 'initRepo' as const,
              label: '初始化 git 仓库',
              changes: [
                `在该目录运行 git init -b ${initBranch}`,
                `做一次空的初始提交（${INITIAL_COMMIT_MESSAGE}），目录里已有的文件不会被提交，留给你自己决定`,
                `随后一并补全：缺少的 .gitignore / CLAUDE.md（自动提交，只提交这两个文件）、主工作分支 / 发布分支，一次点完`
              ]
            }
          }
        : {})
    })
    return [...items, claudeItem(facts)]
  }
  if (facts.gitIsFile) {
    return [...items, { id: 'repo', level: 'error', title: '是 git worktree，不是主仓库', detail: worktreeRepoMessage(input.repoPath) }, claudeItem(facts)]
  }
  items.push({ id: 'repo', level: 'ok', title: 'git 仓库' })
  if (!facts.hasCommits) {
    items.push({
      id: 'commits',
      level: 'error',
      title: '没有任何提交',
      detail: noCommitsMessage(input.repoPath),
      fix: {
        id: 'initialCommit',
        label: '创建初始空提交',
        changes: [`做一次空的初始提交（${INITIAL_COMMIT_MESSAGE}），目录里已有的文件不会被提交`, `随后一并补全 .gitignore / CLAUDE.md（自动提交）与分支`]
      }
    })
  } else {
    items.push({ id: 'commits', level: 'ok', title: '已有提交' })
    items.push(
      facts.dirtyCount > 0
        ? { id: 'clean', level: 'warn', title: `工作区不干净（${facts.dirtyCount} 项未提交）`, detail: '只是警告，不阻止创建；agent 的 worktree 不受影响，但主工作目录建议保持干净' }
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
          fix: { id: 'gitignore', label: '补全 .gitignore', changes: [`${facts.gitignoreText === undefined ? '新建' : '追加到'} .gitignore：${missing.join('、')}，并自动提交（只提交这个文件）`] }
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
          fix: { id: 'claudeMd', label: '生成最小 CLAUDE.md 模板', changes: [`在仓库根目录新建 CLAUDE.md（最小模板），并自动提交（只提交这个文件）；之后请自行补充内容`] }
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
  const providers = facts.claude.providers ?? []
  // 只看所选模型 Profile 实际会用到的 provider：用第三方 provider（如 GLM）的项目不要求 claude-official 可登录
  const bad = providers.filter((p) => !p.ok)
  if (bad.length > 0) {
    return {
      id: 'claude',
      level: 'error',
      title: `claude 凭据无效（${bad.map((p) => p.name).join('、')}）`,
      detail: `${bad.map((p) => (p.detail ? `${p.name}：${p.detail}` : p.name)).join('；')}。请在设置页检查该 Model Provider 的地址与密钥，或改选其他模型 Profile`
    }
  }
  if (providers.length === 0) return { id: 'claude', level: 'ok', title: 'claude CLI 可用' }
  return { id: 'claude', level: 'ok', title: `claude CLI 可用，${providers.map((p) => p.name).join('、')} 凭据有效` }
}

/** 是否存在会阻止创建的错误项。 */
export function hasBlockingError(items: PreflightItem[]): boolean {
  return items.some((i) => i.level === 'error')
}
