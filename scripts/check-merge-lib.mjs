// 合并检查的选择逻辑（TK-572）：这次改动要跑哪些耗时测试（vitest.config.ts 的 real-process 组）。
//
// 三种依据，任何一种命中就跑：
// 1. 测试文件本身改了；
// 2. 导入关系：测试直接或间接 import 了改动的文件（vitest 的依赖图，`?raw` 导入也算）；
// 3. 对应表 PATH_TESTS：用例按路径执行或读取、没有导入关系的文件（bash 脚本等）。
// 拿不准就全跑：改动列表为空或取不到、改了 ALL_PATTERNS 里的文件、或改了本文件不认识的路径。
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import process from 'node:process'

export const SLOW_PROJECT = 'real-process'

/** 影响所有测试的文件：改了就全跑。 */
const ALL_PATTERNS = [
  /(^|\/)package\.json$/,
  /^yarn\.lock$/,
  /^\.yarnrc\.yml$/,
  /^\.yarn\//,
  /^vitest\.config\.ts$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /^tests\/helpers\//,
  /^scripts\/check-merge/
]

/** 没有导入关系的文件 → 用到它的耗时测试；空列表 = 确认过没有耗时测试用到它。scripts/ 与 resources/bin/ 下的每个文件都要列（有测试守护）。 */
export const PATH_TESTS = {
  'resources/bin/flagship': ['tests/main/external/cli.test.ts'],
  'resources/bin/hang-guard.sh': ['tests/scripts/hangGuard.test.ts'],
  // 用例把它打包后再执行
  'src/main/cli.ts': ['tests/main/external/cli.test.ts'],
  'scripts/release.sh': ['tests/main/update/releaseScript.test.ts'],
  'scripts/sensitive-scan.mjs': ['tests/scripts/sensitiveScanCli.test.ts', 'tests/main/update/releaseScript.test.ts'],
  'scripts/sensitive-scan-lib.mjs': ['tests/scripts/sensitiveScanCli.test.ts', 'tests/main/update/releaseScript.test.ts'],
  'scripts/install-local.sh': ['tests/main/update/installScripts.test.ts'],
  'scripts/update-watchdog.sh': ['tests/scripts/updateWatchdog.test.ts'],
  'scripts/sign-mac.sh': ['tests/scripts/signMac.test.ts'],
  'scripts/sync-remote.sh': ['tests/scripts/syncRemote.test.ts'],
  'scripts/resource-check.mjs': ['tests/scripts/resourceCheckCli.test.ts'],
  'scripts/resource-check-lib.mjs': ['tests/scripts/resourceCheckCli.test.ts'],
  'scripts/resource-check-lib.d.mts': [],
  'scripts/after-pack.mjs': [],
  'scripts/build-icon.sh': [],
  'scripts/fix-node-pty.mjs': [],
  'scripts/pre-commit.mjs': [],
  'scripts/pre-commit-plan.mjs': [],
  'scripts/pre-commit-plan.d.mts': [],
  'scripts/setup-hooks.mjs': [],
  'scripts/setup-signing.sh': [],
  // 测试用时记录（TK-631）：普通测试直接 import
  'scripts/test-timings-lib.mjs': [],
  'scripts/test-timings-lib.d.mts': [],
  'scripts/test-timings-vitest.mjs': [],
  'scripts/test-timings-vitest.d.mts': [],
  'scripts/test-timings-playwright.mjs': [],
  'scripts/test-timings.mjs': [],
  'scripts/worktree-setup.sh': ['tests/scripts/worktreeSetupScript.test.ts'],
  'scripts/worktree-setup.mjs': ['tests/scripts/worktreeSetupScript.test.ts'],
  // 逻辑由普通测试直接 import 覆盖，耗时测试跑一遍接线
  'scripts/worktree-setup-lib.mjs': ['tests/scripts/worktreeSetupScript.test.ts'],
  'scripts/worktree-setup-lib.d.mts': [],
  // 逻辑由普通测试直接 import 覆盖（tests/scripts/depsCheck.test.ts）
  'scripts/deps-check-lib.mjs': [],
  'scripts/deps-check-lib.d.mts': [],
  'scripts/spikes/attach-spike.ts': []
}

/**
 * 普通测试里直接读取仓库源码目录（src/、scripts/、resources/ 等）的守护测试（TK-615）。
 * 它们与改动的文件没有导入关系，`--related` 按导入关系挑不到，所以 `--related` 时总是运行。
 * 名单由 tests/scripts/checkMergeRules.test.ts 核对：普通测试新增这类读取、又不在这里登记，就会失败。
 */
export const SCAN_GUARD_TESTS = [
  'packages/board-core/tests/boundary.test.ts',
  'tests/main/project/deliveryGuard.test.ts',
  'tests/main/project/prompts.test.ts',
  'tests/main/appDirsGuard.test.ts',
  'tests/main/mergeChecksGuard.test.ts',
  'tests/main/eventTextGuard.test.ts',
  'tests/main/oneShotGuard.test.ts',
  'tests/main/repoPathGuard.test.ts',
  'tests/shared/glossaryGuard.test.ts',
  'tests/main/sessionStateGuard.test.ts',
  'tests/main/taskStatusGuard.test.ts',
  'tests/main/session/settingsFile.test.ts',
  'tests/renderer/stylesLayout.test.ts',
  'tests/scripts/checkMergeRules.test.ts'
]

/** 由导入关系判断的文件。 */
const GRAPH_PATTERNS = [/^src\//, /^tests\//, /^packages\/[^/]+\/(src|tests)\//, /^resources\/(prompts|setup)\//]

/** 耗时测试用不到的文件。 */
const UNRELATED_PATTERNS = [
  /^docs\//,
  /^e2e\//,
  /^demo\//,
  /^\.github\//,
  /^\.githooks\//,
  /^playwright\.config\.ts$/,
  /^eslint\.config\.mjs$/,
  /^electron\.vite\.config\.ts$/,
  /^electron-builder\.yml$/,
  /^\.gitignore$/,
  /^LICENSE$/,
  /^resources\/icon/,
  /^resources\/mascot\//,
  /^packages\/dsh-plugin\//,
  /\.md$/
]

/**
 * 按路径分类。
 * @param {readonly string[] | undefined} files 改动的文件（相对仓库根目录）；undefined = 取不到
 * @returns {{ all: string } | { graph: string[]; tests: string[] }} all = 全跑的原因
 */
export function classify(files) {
  if (!files) return { all: '取不到改动列表' }
  if (files.length === 0) return { all: '没有发现改动' }
  const graph = []
  const tests = new Set()
  for (const f of files) {
    if (ALL_PATTERNS.some((p) => p.test(f))) return { all: `改了 ${f}` }
    const mapped = Object.hasOwn(PATH_TESTS, f) ? PATH_TESTS[f] : undefined
    for (const t of mapped ?? []) tests.add(t)
    if (GRAPH_PATTERNS.some((p) => p.test(f))) graph.push(f)
    else if (!mapped && !UNRELATED_PATTERNS.some((p) => p.test(f))) return { all: `不能判断 ${f} 影响哪些测试` }
  }
  return { graph, tests: [...tests] }
}

/**
 * 与主工作分支相比改动的文件：已提交、已暂存、未暂存、未跟踪的都算，改名算删除加新增。
 * 在任务分支上、试合并但未提交（HEAD 在主工作分支上，改动都在暂存区）、合并提交之后都适用。取不到时返回 undefined。
 * @param {string} cwd
 * @param {string} base 主工作分支
 * @returns {{ from: string; files: string[] } | undefined}
 */
export function changedFiles(cwd, base) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  const list = (out) => out.split('\0').filter((f) => f !== '')
  try {
    const root = git('rev-parse', '--show-toplevel').trim()
    const from = git('merge-base', 'HEAD', base).trim()
    const files = new Set([
      ...list(git('-C', root, 'diff', '--name-only', '--no-renames', '-z', from)),
      ...list(git('-C', root, 'ls-files', '--others', '--exclude-standard', '-z'))
    ])
    return { from, files: [...files].sort() }
  } catch {
    return undefined
  }
}

/**
 * 打开依赖图；用完要 close()。同一个实例可以反复查询。
 * @param {string} root 仓库根目录
 */
export async function openSelector(root) {
  const { createVitest } = await import('vitest/node')
  const vitest = await createVitest('test', { root, watch: false, run: true, project: [SLOW_PROJECT], related: [] })
  const paths = (specs) => specs.map((s) => relative(root, s.moduleId)).sort()
  const all = paths(await vitest.globTestSpecifications())
  if (all.length === 0) throw new Error(`没有找到 ${SLOW_PROJECT} 组的测试文件`)
  return {
    all,
    /**
     * @param {readonly string[] | undefined} files
     * @returns {Promise<{ run: string[]; skip: string[]; reason?: string }>} reason = 全跑的原因
     */
    async select(files) {
      const c = classify(files)
      if ('all' in c) return { run: all, skip: [], reason: c.all }
      const run = new Set(c.tests.filter((t) => all.includes(t)))
      if (c.graph.length > 0) {
        vitest.config.related = c.graph.map((f) => resolve(root, f))
        for (const t of paths(await vitest.getRelevantTestSpecifications())) run.add(t)
      }
      return { run: all.filter((t) => run.has(t)), skip: all.filter((t) => !run.has(t)) }
    },
    close: () => vitest.close()
  }
}

/**
 * 与改动有导入关系的普通测试，加上总是要跑的守护测试。
 * @param {string} root 仓库根目录
 * @param {readonly string[]} files 改动的文件
 * @returns {Promise<string[]>}
 */
export async function relatedUnitTests(root, files) {
  const graph = files.filter((f) => GRAPH_PATTERNS.some((p) => p.test(f)))
  if (graph.length === 0) return [...SCAN_GUARD_TESTS]
  const { createVitest } = await import('vitest/node')
  const vitest = await createVitest('test', { root, watch: false, run: true, project: ['unit'], related: graph.map((f) => resolve(root, f)) })
  try {
    return [...new Set([...SCAN_GUARD_TESTS, ...(await vitest.getRelevantTestSpecifications()).map((s) => relative(root, s.moduleId))])]
  } finally {
    await vitest.close()
  }
}

/** 主工作分支：优先本地的，没有就用远端的。 */
export function resolveBase(cwd, name = process.env.FLAGSHIP_CHECK_BASE || 'develop') {
  for (const ref of [name, `origin/${name}`]) {
    try {
      execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, stdio: 'ignore' })
      return ref
    } catch {
      // 试下一个
    }
  }
  return name
}

/** 仓库根目录（本文件在 scripts/ 下）。 */
export const repoRoot = () => {
  const root = join(import.meta.dirname, '..')
  if (!existsSync(join(root, 'vitest.config.ts'))) throw new Error(`${root} 不是仓库根目录`)
  return root
}
