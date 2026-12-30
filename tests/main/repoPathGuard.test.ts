import { promises as fs } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { REPO_PATH_CATEGORIES, REPO_PATH_REGISTRY, type RepoPathEntry, type RepoPathCategory } from '../helpers/repoPathRegistry'

/**
 * 防回归守护（本机看板 TK-48）：除发布与项目创建外，Flagship 不动仓库目录——读写工作区一律在主工作目录。
 * 项目的仓库目录在代码里只以 `repoPath` 这个名字出现，所以数每个文件里这个名字的个数，与登记表比对；
 * 新增一处没登记的用法就失败，并提示先判断它是不是在读写工作区文件（是就改用主工作目录，不是就登记并写明理由）。
 */

const ROOTS = ['src/main', 'src/preload', 'src/renderer']
const NAME = 'repoPath'

async function sourceFiles(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) await sourceFiles(p, out)
    else if ((p.endsWith('.ts') || p.endsWith('.tsx')) && !p.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** 文件里名为 repoPath 的标识符所在的行号（注释与字符串里的不算）。 */
export function repoPathLines(source: string, fileName: string): number[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const lines: number[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === NAME) lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return lines
}

/** 实际个数与登记不一致之处的说明（空数组 = 一致）。 */
function problems(actual: Record<string, number>, registry: Record<string, RepoPathEntry>): string[] {
  const out: string[] = []
  for (const [file, count] of Object.entries(actual).sort()) {
    const entry = registry[file]
    if (!entry) {
      out.push(`${file}：新出现了 ${count} 处 ${NAME}，但没有登记`)
      continue
    }
    if (entry.count !== count) out.push(`${file}：登记的是 ${entry.count} 处，实际 ${count} 处（${count > entry.count ? `多了 ${count - entry.count} 处` : `少了 ${entry.count - count} 处`}）`)
    else if (!(entry.category in REPO_PATH_CATEGORIES)) out.push(`${file}：归类「${entry.category}」不在已知的归类里`)
    else if (entry.reason.trim() === '') out.push(`${file}：登记缺少理由`)
  }
  for (const file of Object.keys(registry).sort()) if (!(file in actual) && registry[file]?.count !== 0) out.push(`${file}：登记的是 ${registry[file]?.count} 处，实际 0 处（少了 ${registry[file]?.count} 处）`)
  return out
}

const HOW_TO_FIX = [
  `新增的那一处如果在读写工作区文件、列目录、创建 / 修改 / 删除文件或提交：已有项目一律在主工作目录（检出主工作分支的目录）里做，`,
  `  不要用仓库目录 repoPath——见 src/main/controller/integration.ts（integrationLocationOfCtx / projectFileRoot）与 src/main/git/integrationDir.ts。`,
  `确实需要用到仓库目录（只走 git 对象、只是路径字符串、讨论的绑定路径、发布或项目创建的例外）：在 tests/helpers/repoPathRegistry.ts 里登记或更新个数，并在理由里写清楚它做什么。`,
  `归类含义：${Object.entries(REPO_PATH_CATEGORIES)
    .map(([k, v]) => `${k} = ${v}`)
    .join('；')}`
].join('\n')

describe('仓库目录使用守护（本机看板 TK-48）', () => {
  it('src/main、src/preload、src/renderer 里每一处 repoPath 都与登记表一致', async () => {
    const files = (await Promise.all(ROOTS.map((r) => sourceFiles(r)))).flat()
    expect(files.length).toBeGreaterThan(100) // 目录读错了（比如工作目录不对）时不要静默通过
    const actual: Record<string, number> = {}
    for (const f of files) {
      const n = repoPathLines(await fs.readFile(f, 'utf8'), f).length
      if (n > 0) actual[relative(process.cwd(), f).split('\\').join('/')] = n
    }
    const issues = problems(actual, REPO_PATH_REGISTRY)
    if (issues.length > 0) throw new Error(['仓库目录 repoPath 的使用点与登记表不一致：', ...issues.map((i) => `- ${i}`), '', HOW_TO_FIX].join('\n'))
  })

  it('守护自己：新增一处没登记的仓库目录读写会被拦下，并说明多了几处、该怎么处理', () => {
    const registry: Record<string, RepoPathEntry> = {
      'src/main/a.ts': { count: 1, category: 'git-objects', reason: 'git rev-parse' },
      'src/main/b.ts': { count: 2, category: 'binding', reason: '讨论的绑定路径' }
    }
    const count = (source: string, file: string): number => repoPathLines(source, file).length
    // 登记表覆盖到的情况：通过
    expect(problems({ 'src/main/a.ts': count('await git(cfg.repoPath, ["rev-parse", "HEAD"])', 'src/main/a.ts'), 'src/main/b.ts': count('a.repoPath; b.repoPath', 'src/main/b.ts') }, registry)).toEqual([])
    // 新增一处：在仓库目录里读写文件（没登记）→ 失败
    const added = problems({ 'src/main/a.ts': count('await git(cfg.repoPath, ["rev-parse", "HEAD"]); readFile(join(cfg.repoPath, "x"))', 'src/main/a.ts'), 'src/main/b.ts': 2 }, registry)
    expect(added).toEqual(['src/main/a.ts：登记的是 1 处，实际 2 处（多了 1 处）'])
    // 新文件里出现 → 失败
    expect(problems({ 'src/main/c.ts': count('{ repoPath } = cfg', 'src/main/c.ts') }, {})).toEqual(['src/main/c.ts：新出现了 1 处 repoPath，但没有登记'])
    // 少了 / 归类不认识 / 没写理由 → 失败
    expect(problems({ 'src/main/a.ts': 1, 'src/main/b.ts': 1 }, registry)).toEqual(['src/main/b.ts：登记的是 2 处，实际 1 处（少了 1 处）'])
    expect(problems({ 'src/main/a.ts': 1, 'src/main/b.ts': 2 }, { ...registry, 'src/main/b.ts': { count: 2, category: 'whatever' as RepoPathCategory, reason: 'x' } })).toEqual(['src/main/b.ts：归类「whatever」不在已知的归类里'])
    expect(problems({ 'src/main/a.ts': 1, 'src/main/b.ts': 2 }, { ...registry, 'src/main/b.ts': { count: 2, category: 'binding', reason: ' ' } })).toEqual(['src/main/b.ts：登记缺少理由'])
    // 删掉一处用法 → 也要回来更新登记表
    expect(problems({}, { 'src/main/a.ts': registry['src/main/a.ts'] as RepoPathEntry })).toEqual(['src/main/a.ts：登记的是 1 处，实际 0 处（少了 1 处）'])
  })

  it('只数标识符：注释与字符串里出现 repoPath 不算', () => {
    const source = [
      '// 仓库目录 repoPath 不是主工作目录',
      "/* repoPath */",
      "const hint = '不要读 repoPath 的工作区'",
      "const k = 'repoPath' in source ? 1 : 0",
      "const { repoPath } = cfg // 取出 repoPath",
      'type A = { repoPath?: string }'
    ].join('\n')
    expect(repoPathLines(source, 'x.ts')).toEqual([5, 6])
  })
})
