import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { runGit } from '../../helpers/fakeGit/commands'
import { installMemoryTmp, MEMORY_TMP } from '../../helpers/memory/tmpFs'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/**
 * 假 git 与真 git 的对照（TK-576）：同一组步骤两边各做一遍，每一步的退出码、输出，以及最后的文件内容都要一致。
 * 提交时间固定，所以连提交号也相同。普通测试里的 git 都由假 git 应答，这里是它可信的依据：扩充假 git 时要在这里补步骤。
 */
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const realRoot = realpathSync(mkdtempSync(join(tmpdir(), 'fake-git-')))
installMemoryTmp()
afterAll(() => fs.rmSync(realRoot, { recursive: true, force: true }))

type Step = string[] | { put: string; text: string | Buffer; mode?: number } | { del: string } | { from: string; to: string } | { in: string; git: string[] } | { git: string[]; input: string }
const put = (path: string, text: string | Buffer, mode?: number): Step => ({ put: path, text, ...(mode ? { mode } : {}) })
const g = (cmd: string, ...more: string[]): string[] => [...cmd.split(' '), ...more]
const at = (dir: string, cmd: string, ...more: string[]): Step => ({ in: dir, git: g(cmd, ...more) })

interface Result {
  code: number | null
  out: string
  err: string
}
const envAt = (n: number): NodeJS.ProcessEnv => ({
  ...process.env,
  LC_ALL: 'C', TZ: 'UTC', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_AUTHOR_DATE: `${1_700_000_000 + n * 60} +0000`, GIT_COMMITTER_DATE: `${1_700_000_000 + n * 60} +0000`
})
/** 提示性的文字各版本不同，只比较第一行实质内容 */
const firstLine = (s: string): string => s.split('\n').find((l) => l !== '' && !l.startsWith('hint:') && !l.startsWith('Preparing')) ?? ''

function play(root: string, steps: readonly Step[], git: (cwd: string, args: string[], n: number, input?: string) => Result): string[] {
  fs.mkdirSync(join(root, 'repo'), { recursive: true })
  const seen = steps.map((s, n) => {
    if (!Array.isArray(s) && 'put' in s) {
      fs.mkdirSync(dirname(join(root, 'repo', s.put)), { recursive: true })
      fs.writeFileSync(join(root, 'repo', s.put), s.text)
      if (s.mode) fs.chmodSync(join(root, 'repo', s.put), s.mode)
      return `写 ${s.put}`
    }
    if (!Array.isArray(s) && 'del' in s) {
      fs.rmSync(join(root, 'repo', s.del), { recursive: true })
      return `删 ${s.del}`
    }
    if (!Array.isArray(s) && 'from' in s) {
      fs.renameSync(join(root, 'repo', s.from), join(root, 'repo', s.to))
      return `改名 ${s.from}`
    }
    const input = !Array.isArray(s) && 'input' in s ? s.input : undefined
    const [dir, args] = Array.isArray(s) ? ['.', s] : ['in' in s ? s.in : '.', s.git]
    const r = git(join(root, 'repo', dir), args.map((a) => a.replaceAll('<root>', root).replace('<head>', () => git(join(root, 'repo', dir), ['rev-parse', 'HEAD'], n).out.trim())), n, input)
    return `${dir}$ git ${args.join(' ')}\n[${r.code}] ${r.out}${r.code === 0 ? '' : `\n! ${firstLine(r.err)}`}`.replaceAll(root, '<root>')
  })
  const files: string[] = []
  const visit = (rel: string): void => {
    for (const e of fs.readdirSync(join(root, rel)).sort()) {
      if (e === '.git') continue
      const st = fs.lstatSync(join(root, rel, e))
      if (st.isDirectory()) visit(join(rel, e))
      else files.push(`${join(rel, e)} ${st.mode & 0o100 ? 'x' : '-'} ${fs.readFileSync(join(root, rel, e), 'base64')}`)
    }
  }
  visit('.')
  return [...seen, files.join('\n')]
}
const real = (cwd: string, args: string[], n: number, input?: string): Result => {
  const r = spawnSync('git', args, { cwd, env: envAt(n), encoding: 'utf8', ...(input === undefined ? {} : { input }) })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const fake = (cwd: string, args: string[], n: number, input?: string): Result => {
  const r = runGit(args, { cwd, env: envAt(n), ...(input === undefined ? {} : { input: Buffer.from(input) }) })
  return { code: r.code, out: r.stdout.toString(), err: r.stderr }
}
let count = 0
function compare(steps: readonly Step[]): void {
  const name = `case-${++count}`
  const want = play(join(realRoot, name), steps, real)
  const got = play(join(MEMORY_TMP, name), steps, fake)
  const diff = got.flatMap((x, i) => (x === want[i] ? [] : [`假：${x}\n真：${want[i]}`]))
  expect(diff, diff.join('\n\n')).toEqual([])
}

const lines = (n: number, change: Record<number, string> = {}): string => Array.from({ length: n }, (_, i) => `${change[i + 1] ?? `第 ${i + 1} 行`}\n`).join('')
const start: Step[] = [g('init -q -b main'), put('a.txt', lines(12)), put('docs/b.md', '# b\n'), g('add -A'), g('commit -q -m', '初始提交')]

describe('假 git 与真 git 结果一致', () => {
  it('状态、暂存、提交、日志', () => {
    compare([
      g('rev-parse --show-toplevel'),
      g('init -q -b main'),
      g('rev-parse --verify --quiet HEAD'),
      g('status --porcelain=v2 --branch'),
      g('log --oneline'),
      put('a.txt', lines(12)), put('docs/b.md', '# b\n'), put('文档/中文 名.md', '中\n'), put('.gitignore', 'out/\n*.log\n!keep.log\n/top\n'), put('out/x', 'x'), put('d/e.log', 'x'), put('d/keep.log', 'x'), put('top', 'x'), put('d/top', 'x'),
      g('status --porcelain'), g('status --porcelain -z --untracked-files=all'), g('-c core.quotePath=false status --porcelain'), g('ls-files --others --exclude-standard -z'),
      g('check-ignore -q -- out/x'), g('check-ignore -- a.txt d/e.log'),
      { git: ['check-ignore', '-z', '--stdin'], input: 'a.txt\0d/e.log\0out\0d/keep.log\0文档/中文 名.md\0' }, { git: ['check-ignore', '-z', '--stdin'], input: 'a.txt\0' }, g('--no-optional-locks status --porcelain -z --untracked-files=all'),
      g('add -A'), g('commit -m', '第一行\n\n正文\n'),
      g('commit -m', '没有改动'), g('commit -q --allow-empty -m', '空提交'),
      put('a.txt', lines(12, { 2: '改 2', 11: '改 11' })), put('run.sh', '#!/bin/sh\n', 0o755), { del: 'docs/b.md' }, g('add run.sh'),
      g('status --porcelain'), g('status --porcelain=v2 --branch'), g('status --porcelain --untracked-files=no -- docs'),
      g('diff'), g('diff --numstat'), g('diff --cached --name-status'), g('diff --cached --quiet'), g('diff --quiet -- d'), g('diff --binary HEAD'),
      g('commit -q -m', '只提交一个文件', '--', 'docs/b.md'), g('status --porcelain'),
      g('add nope'), g('add out/x'), g('commit -q -am', '其余'),
      g('log --format=%H%x1f%h%x1f%P%x1f%s%x1f%ct%x1f%cI%x1f%an'), g('log -1 --format=%B%x01 HEAD~2'), g('log --oneline --stat -2'), g('log -1 --format=%h -- docs/b.md'), g('log --oneline nope'),
      g('show HEAD:a.txt'), g('show HEAD:nope'), g('show --name-status --format= HEAD'), g('ls-tree -r -l HEAD'), g('ls-tree --name-only -z HEAD'), g('ls-tree -r HEAD:d'),
      g('rev-parse HEAD HEAD~1 HEAD^{tree} HEAD:a.txt'), g('rev-parse --short HEAD'), g('rev-parse --verify nope'), g('rev-parse --verify --quiet refs/heads/nope^{commit}'),
      g('rev-parse --git-dir --git-common-dir'), at('d', 'rev-parse --show-toplevel --git-common-dir'), g('rev-parse --path-format=absolute --git-path MERGE_HEAD'),
      g('cat-file -t HEAD'), g('cat-file -s HEAD:a.txt'), g('cat-file -e HEAD:nope'), g('ls-files'), g('ls-files --error-unmatch -- nope'), at('d', 'ls-files')
    ])
  })

  it('忽略查询两步（TK-611）：--no-index 只匹配规则，已跟踪的命中后再用 ls-files --cached 去掉', () => {
    compare([
      ...start,
      put('.gitignore', 'out/\n*.log\n'), put('out/x', 'x'), put('d/e.log', 'x'), put('d/f.log', 'x'),
      g('add -f out/x'), g('commit -q -m', '强制跟踪一个被忽略的文件'),
      { git: g('check-ignore -z --no-index --stdin'), input: 'out/x\0d/e.log\0d/f.log\0a.txt\0' },
      { git: g('check-ignore -z --stdin'), input: 'out/x\0d/e.log\0' },
      g('--literal-pathspecs ls-files -z --cached --', 'out/x', 'd/e.log', 'd/f.log'),
    ])
  })

  it('分支、引用、切换', () => {
    compare([
      ...start,
      g('branch --show-current'), g('branch feat/x'), g('branch feat/x'), g('branch bad..name'), g('branch y nope'), g('branch feat'),
      g('switch -q -c dev main'), put('a.txt', lines(12, { 1: 'dev' })), g('commit -q -am', 'dev'), g('switch main'), put('a.txt', '没提交\n'), g('switch dev'), g('checkout -q -- a.txt'), g('switch -q dev'),
      put('new.txt', 'dev\n'), g('add new.txt'), g('commit -q -m', 'new'), g('switch -q main'), put('new.txt', '挡路\n'), g('switch dev'), { del: 'new.txt' },
      g('branch'), g('branch --list', 'feat/*'), g('rev-list --count main..dev'), g('rev-list --left-right --count main...dev'), g('rev-list main..dev'), g('merge-base main dev'), g('merge-base --is-ancestor main dev'), g('merge-base --is-ancestor dev main'),
      g('for-each-ref --format=%(refname:short)%09%(objectname) refs/heads'), g('for-each-ref --contains dev --format=%(refname) refs/heads'),
      g('branch -d dev'), g('branch -D dev'), g('branch -D dev'), g('branch -D main'), g('switch -q --detach HEAD'), g('branch --show-current'), g('rev-parse --abbrev-ref HEAD'), g('symbolic-ref -q HEAD'), g('switch -q main'), g('symbolic-ref --short HEAD'),
      g('update-ref refs/keep/a HEAD'), g('update-ref refs/keep/a HEAD nope'), g('rev-parse refs/keep/a'), g('update-ref refs/keep/a HEAD 0000000000000000000000000000000000000000'), g('update-ref -d refs/keep/a'), g('update-ref refs/keep/b HEAD 0000000000000000000000000000000000000000'), g('rev-parse refs/keep/b'), g('update-ref -d refs/keep/b'), g('rev-parse --verify -q refs/keep/a'), g('branch -m main trunk'), g('branch --show-current'),
      g('config user.x v'), g('config user.x'), g('config --unset user.x'), g('config user.x'), g('branch --no-track other trunk'), g('switch --quiet --detach'), g('branch --show-current'), g('switch -q trunk'), g('switch nope'), g('checkout nope'), g('rev-parse --abbrev-ref @{upstream}')
    ])
  })

  it('远端：列出、只查指定的引用、拉取指定分支、目录被记成 submodule', () => {
    compare([
      ...start,
      g('remote'), g('init -q -b trunk ../up'), at('../up', 'commit -q --allow-empty -m', '远端'), at('../up', 'branch work'), at('../up', 'branch a/work'),
      g('remote add origin <root>/up'), g('remote add backup <root>/none'), g('remote add origin x'), g('remote'),
      g('ls-remote --symref origin HEAD refs/heads/work'), g('ls-remote --symref origin HEAD refs/heads/nope'), g('ls-remote --symref backup HEAD refs/heads/work'),
      g('fetch --quiet --no-tags --no-recurse-submodules origin +refs/heads/work:refs/remotes/origin/work +refs/heads/trunk:refs/remotes/origin/trunk'),
      g('fetch --quiet --no-tags --no-recurse-submodules origin +refs/heads/nope:refs/remotes/origin/nope'),
      g('fetch --quiet --no-tags --no-write-fetch-head --no-recurse-submodules ../up +refs/heads/*:refs/x/heads/* +refs/tags/*:refs/x/tags/* +HEAD:refs/x/HEAD'), g('for-each-ref refs/x/'), g('fetch --quiet --no-tags --no-recurse-submodules backup +refs/heads/work:refs/remotes/backup/work'),
      g('for-each-ref'), g('symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk'), g('symbolic-ref -q refs/remotes/origin/HEAD'), g('rev-parse --verify --quiet refs/remotes/origin/HEAD'),
      g('branch --no-track work refs/remotes/origin/work'), g('config branch.work.remote origin'), g('config branch.work.merge refs/heads/work'), g('rev-parse --abbrev-ref work@{upstream}'),
      g('commit -q --allow-empty -m', '本地'), g('push --no-follow-tags --no-recurse-submodules origin <head>:refs/heads/made'), g('rev-parse refs/remotes/origin/made'), g('push --no-follow-tags --no-recurse-submodules origin <head>:refs/heads/made'),
      g('commit -q --allow-empty -m', '又一个'), g('push --no-follow-tags --no-recurse-submodules origin <head>:refs/heads/made'), at('../up', 'log --format=%s made'),
      g('push --no-follow-tags --no-recurse-submodules origin <head>:refs/heads/work'), at('../up', 'for-each-ref refs/heads'), g('push --no-follow-tags --no-recurse-submodules backup <head>:refs/heads/work'),
      g('init -q libs/sub'), at('libs/sub', 'commit -q --allow-empty -m', 'sub'), at('libs/sub', 'rev-parse --path-format=absolute --show-toplevel --git-common-dir --show-superproject-working-tree'),
      g('update-index --add --cacheinfo', '160000,1111111111111111111111111111111111111111,libs/sub'), at('libs/sub', 'rev-parse --path-format=absolute --show-toplevel --git-common-dir --show-superproject-working-tree')
    ])
  })

  it('合并：快进、三方、冲突、中止、挡路的文件', () => {
    compare([
      ...start,
      g('switch -q -c t1'), put('a.txt', lines(12, { 1: 't1' })), put('t1.txt', 't1\n'), g('add -A'), g('commit -q -m', 't1'),
      g('switch -q main'), g('merge --ff-only -q t1'), g('merge t1'), g('log --oneline'),
      g('switch -q -c t2'), put('a.txt', lines(12, { 1: 't1', 10: 't2' })), g('commit -q -am', 't2'),
      g('switch -q main'), put('m.txt', 'm\n'), g('add -A'), g('commit -q -m', 'main 前进'), g('merge --ff-only t2'),
      g('merge-tree --write-tree --no-messages main t2'), g('commit-tree main^{tree} -p main -p t2 -m', '两个父提交'),
      g('merge --no-ff --no-commit t2'), g('status --porcelain'), g('rev-parse MERGE_HEAD'), g('diff --cached --name-only --no-renames -z'), g('write-tree'), g('commit -q -m', '合并 t2'), g('log --format=%h%x20%p%x20%s'), g('rev-parse HEAD^1 HEAD^2'), g('log --merges -n1 --format=%H -F', '--grep=合并 t2'), g('diff --name-only -z HEAD^1 HEAD'),
      g('switch -q -c t3 HEAD~1'), put('a.txt', lines(12, { 10: 't3 改同一行' })), { del: 'm.txt' }, put('n.txt', 't3\n'), g('add -A'), g('commit -q -m', 't3'),
      g('switch -q main'), put('m.txt', 'm 改过\n'), put('n.txt', 'main\n'), g('add -A'), g('commit -q -m', 'main 再前进'),
      g('merge --no-ff --no-commit t3'), g('status --porcelain'), g('status --porcelain=v2'), g('diff --name-only --diff-filter=U -z'), g('commit -m x'), g('switch t3'), g('merge --abort'), g('status --porcelain'), g('merge --abort'),
      put('a.txt', '没提交\n'), g('merge --no-edit t3'), g('checkout -q HEAD -- a.txt'), g('merge nope'), g('merge -q --no-edit t3'), put('a.txt', '解决\n'), put('n.txt', '解决\n'), g('add -A'), g('commit -q --no-edit'), g('log -1 --format=%B%p'), g('status --porcelain'),
      g('switch -q -c t4 HEAD~1'), put('late.txt', 't4\n'), g('add -A'), g('commit -q -m', 't4'), g('switch -q main'), put('late.txt', '没跟踪\n'), g('merge t4'), { del: 'late.txt' }, g('merge --no-edit t4'),
      g('switch -q -c msg t1'), put('msg.txt', '1\n'), g('add -A'), g('commit -q -m', 'msg'), g('merge --no-ff --no-commit -m', '同步 main', 't2'), g('commit --no-edit -q'), g('log -1 --format=%B%p'),
      g('switch -q -c trunk t2'), g('merge --no-edit t3'), g('merge --abort'), g('switch -q -c t5 t1'), put('t5', '5\n'), g('add t5'), g('commit -q -m', 't5'), g('switch -q trunk'), g('merge -q --no-edit t5'), g('log -1 --format=%B'),
      // 撤销合并提交：不动没提交的改动，会盖掉时拒绝
      put('run.log', '没跟踪\n'), put('t5', '改过\n'), g('reset --keep --quiet HEAD~1'), g('status --porcelain'), g('checkout -q -- t5'), put('t1.txt', '无关的改动\n'), g('diff --name-only --diff-filter=D -z'), { del: 't1.txt' }, g('diff --name-only --diff-filter=D -z'), put('t1.txt', '无关的改动\n'), g('reset --keep --quiet HEAD~1'), g('status --porcelain'), g('log -1 --format=%s'), g('checkout -q -- t1.txt'),
      g('merge --no-ff --no-commit t5'), g('reset --keep --quiet HEAD~1'), g('merge --abort')
    ])
  })

  it('变基：重放、变空的丢掉、冲突后中止', () => {
    const off = ['updateRefs', 'autoStash', 'rebaseMerges', 'autoSquash'].flatMap((k) => ['-c', `rebase.${k}=false`])
    const rebase = (...more: string[]): string[] => [...off, 'rebase', '--quiet', ...more]
    compare([
      ...start,
      g('switch -q -c t1'), put('a.txt', lines(12, { 1: 't1' })), g('commit -q -am', 't1 改'), put('t1.txt', 't1\n'), g('add -A'), g('commit -q -m', 't1 加'),
      g('switch -q -c r1'), rebase('--no-fork-point', 'main'), g('rev-parse HEAD'),
      g('switch -q main'), put('a.txt', lines(12, { 12: 'main' })), g('commit -q -am', 'main 前进'),
      g('switch -q r1'), rebase('--no-fork-point', 'main'), g('log --format=%H%x20%P%x20%s'), g('status --porcelain=v2 --branch'), g('branch'), g('rev-parse t1'),
      g('switch -q -c c1 t1'), put('a.txt', lines(12, { 1: 't1', 12: 'c1' })), g('commit -q -am', 'c1 冲突'), rebase('--no-fork-point', 'main'), g('diff --name-only --diff-filter=U -z'), g('branch --show-current'), g('rebase --abort'), g('branch --show-current'), g('status --porcelain'), g('log --format=%s'), g('rebase --abort'),
      g('switch -q -c same t1~2'), put('a.txt', lines(12, { 12: 'main' })), g('commit -q -am', '和 main 一样'), rebase('--no-fork-point', 'main'), g('rev-parse HEAD main'), g('status --porcelain')
    ])
  })

  it('worktree：新建、列出、占用、登记残留、删除', () => {
    compare([
      ...start,
      g('worktree add -b w1 ../wt/one main'), g('worktree list --porcelain'), g('worktree add ../wt/two main'), g('worktree add ../wt/two w1'), g('worktree add -q --detach ../wt/two HEAD'), g('worktree add -b w1 ../wt/x'), g('worktree add ../wt/one w1'), g('worktree add ../wt/x nope'),
      at('../wt/one', 'rev-parse --path-format=absolute --git-common-dir'), at('../wt/one', 'rev-parse --git-dir'), at('../wt/one', 'rev-parse --path-format=absolute --git-path MERGE_HEAD'), at('../wt/one', 'branch --show-current'), at('../wt/two', 'status --porcelain=v2 --branch'), at('../wt/one', 'branch'),
      put('../wt/one/new.txt', 'x\n'), g('worktree remove ../wt/one'), at('../wt/one', 'add -A'), at('../wt/one', 'commit -q -m', 'w1'), g('switch w1'), g('branch -D w1'), g('worktree remove ../wt/one'), g('branch -D w1'),
      { del: '../wt/two' }, g('worktree list --porcelain'), g('worktree add ../wt/two main'), g('worktree prune'), g('worktree list --porcelain'), g('worktree add ../wt/two'), g('worktree remove --force --force ../wt/two'), g('worktree remove ../wt/none'), g('worktree remove .'),
      g('worktree add -q ../wt/three'), g('worktree move ../wt/three ../wt/four'), g('worktree list --porcelain'), at('../wt/four', 'status --porcelain=v2 --branch'),
      // 目录被直接改名：登记还是旧位置，repair 补上
      { from: '../wt/four', to: '../wt/five' }, g('worktree list --porcelain'), g('worktree repair ../wt/five'), g('worktree repair ../wt/five'), g('worktree list --porcelain'), at('../wt/five', 'switch --quiet --detach'),
      // 没跟踪的同名文件：不覆盖（真 git 默认会盖掉被忽略的，--no-overwrite-ignore 不会）
      g('switch -q -c env'), put('.env', '1\n'), g('add .env'), g('commit -q -m', 'env'), g('switch -q main'), put('../wt/five/.env', '本机\n'), at('../wt/five', 'switch --quiet --no-overwrite-ignore --detach env'), at('../wt/five', 'branch --show-current'),
      // 先不检出文件，之后按现有文件重建暂存区
      g('worktree add --no-checkout --detach ../wt/bare main'), at('../wt/bare', 'status --porcelain'), at('../wt/bare', 'reset --quiet'), at('../wt/bare', 'status --porcelain'), g('hash-object -w a.txt docs/b.md')
    ])
  })

  it('移动、提交摘要与统计', () => {
    compare([
      ...start,
      put('src/deep/x.ts', lines(60)), put('src/run.sh', 'a\n'), g('add -A'), g('commit -m', '新增'),
      g('mv docs/b.md docs/c.md'), g('mv docs/c.md nope/c.md'), g('mv docs/c.md a.txt'), g('mv none x'), g('mv src/deep src/moved'), g('status --porcelain'), g('commit -m', '移动'),
      put('a.txt', lines(200)), put('src/moved/x.ts', lines(60, { 3: '改' })), put('bin', Buffer.from([0, 1])), put('src/run.sh', 'a\n', 0o755), g('add -A'), g('commit -m', '大改动'),
      g('log -1 --stat --format=%h'), g('show --stat --format= HEAD~1'), g('mv src/moved docs'), g('commit -q -am', '移进目录'), g('ls-files'), g('rev-parse --absolute-git-dir'),
      g('switch -q -c side HEAD~1'), put('side.txt', 's\n'), g('add -A'), g('commit -q -m', 'side'), g('merge --no-edit main'), g('switch -q main'), g('merge side')
    ])
  })

  it('应用补丁、清空暂存区', () => {
    const patch = 'diff --git a/a.txt b/a.txt\nindex 0000000..1111111 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n 第1行\n-第2行\n+改\n 第3行\ndiff --git a/n.txt b/n.txt\nnew file mode 100644\nindex 0000000..2222222\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+新\n\\ No newline at end of file\n'
    compare([...start, put('a.txt', '第1行\n第2行\n第3行\n第4行\n'), g('add -A'), g('commit -q -m', 'x'), put('.git/p', patch), g('apply --whitespace=nowarn .git/p'), g('diff'), g('status --porcelain'), g('apply --whitespace=nowarn .git/p'), g('read-tree --empty'), g('ls-files'), g('status --porcelain')])
  })

  it('改名识别、补丁、删除、还原', () => {
    compare([
      ...start,
      put('moved.txt', lines(12, { 5: '改名后又改' })), { del: 'a.txt' }, put('空 格.txt', 'x'), put('bin', Buffer.from([0, 1, 2])), g('add -A'),
      g('status --porcelain'), g('status --porcelain -z'), g('status --porcelain=v2'), g('diff --cached'), g('diff --cached --no-renames --name-status'), g('diff --cached --numstat -z --no-renames'), g('commit -q -m', '改名'),
      g('show --format= --name-status -M HEAD'), g('diff-tree -r -M --raw -z --no-abbrev HEAD~1 HEAD'), g('diff --stat --no-renames HEAD~1 HEAD -- docs moved.txt'), g('diff HEAD~1..HEAD --name-only'),
      g('rm -q docs/b.md'), g('status --porcelain'), g('reset -q -- docs/b.md'), g('status --porcelain'), g('checkout -q HEAD -- docs/b.md'), put('moved.txt', '改\n'), g('rm moved.txt'), g('rm -r -q --cached --ignore-unmatch -- moved.txt nope'), g('status --porcelain'),
      put('尾.txt', '没有换行'), g('add 尾.txt'), g('commit -q --amend --no-edit'), g('log --oneline'), put('尾.txt', '没有换行\n多一行\n'), g('diff'), g('reset --hard HEAD~1'), g('status --porcelain'), g('log --oneline'),
      g('commit-tree HEAD^{tree} -p HEAD -m', '悬空'), g('fetch nope')
    ].slice(0, -1))
  })
})
