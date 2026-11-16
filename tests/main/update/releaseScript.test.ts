import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/** 每个用例要跑完整的 release.sh（约 40 次 git 调用），机器繁忙时远超单个进程用例的超时 */
const SCRIPT_TIMEOUT_MS = REAL_PROCESS_TIMEOUT_MS * 4

const SCRIPT = resolve(__dirname, '../../../scripts/release.sh')

let root: string
let repo: string

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const sha = (ref: string): string => git(repo, 'rev-parse', ref)

/** 临时仓库：main（v0.1.0）与领先一个提交的 develop；仓库根检出 develop（相当于 reviewer 的集成目录）。 */
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fl-relsh-')))
  repo = join(root, 'repo')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 't@t')
  git(repo, 'config', 'user.name', 't')
  copyFileSync(SCRIPT, join(repo, 'scripts', 'release.sh'))
  writeFileSync(join(repo, 'package.json'), '{\n  "name": "x",\n  "version": "0.1.0"\n}\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'init')
  git(repo, 'checkout', '-q', '-b', 'develop')
  writeFileSync(join(repo, 'feature.txt'), 'f\n')
  git(repo, 'add', 'feature.txt')
  git(repo, 'commit', '-q', '-m', 'feat')
})
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

function release(args: string[] = [], checks = ':'): { code: number; out: string; err: string } {
  const r = spawnSync('bash', ['scripts/release.sh', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, RELEASE_CHECK_COMMANDS: checks } })
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr }
}
const marker = (out: string): string => /FLAGSHIP_DEVELOP_SYNC=(\S+)/.exec(out)?.[1] ?? ''
const lock = (): string => join(repo, '.git', 'flagship-release.lock')

describe('release.sh 同步 develop（TK-85）', () => {
  it('develop 在集成目录检出：发布后 develop == main，且锁文件已删除', () => {
    const r = release()
    expect(r.code).toBe(0)
    expect(marker(r.out)).toBe('synced')
    expect(sha('develop')).toBe(sha('main'))
    expect(git(repo, 'show', 'develop:package.json')).toContain('"version": "0.1.1"')
    expect(git(repo, 'status', '--porcelain')).toBe('') // 工作区随之更新
    expect(existsSync(lock())).toBe(false)
  }, SCRIPT_TIMEOUT_MS)

  it('develop 未被任何 worktree 检出：用 update-ref 快进', () => {
    git(repo, 'checkout', '-q', '--detach')
    const r = release()
    expect(r.code).toBe(0)
    expect(marker(r.out)).toBe('synced')
    expect(sha('develop')).toBe(sha('main'))
  }, SCRIPT_TIMEOUT_MS)

  it('第一步：合并完成后（检查运行时）develop 已经是合并提交 M，且不含版本号提交', () => {
    const probe = join(root, 'probe.txt')
    const r = release([], `git -C "${repo}" rev-parse develop > "${probe}"`)
    expect(r.code).toBe(0)
    const atCheck = execFileSync('cat', [probe], { encoding: 'utf8' }).trim()
    expect(atCheck).not.toBe(sha('main')) // 检查时 develop 还没带版本号
    expect(git(repo, 'show', `${atCheck}:package.json`)).toContain('"version": "0.1.0"')
    expect(git(repo, 'rev-list', '--merges', '--count', `${atCheck}^..${atCheck}`)).toBe('1') // 就是合并提交
  }, SCRIPT_TIMEOUT_MS)

  it('第一步之后检查失败：main 不动，develop 停在合并提交 M（含 main 的历史，没有未发布的版本号）', () => {
    const oldMain = sha('main')
    const r = release([], 'false')
    expect(r.code).not.toBe(0)
    expect(sha('main')).toBe(oldMain)
    expect(git(repo, 'show', 'develop:package.json')).toContain('"version": "0.1.0"')
    expect(git(repo, 'merge-base', '--is-ancestor', oldMain, 'develop') === '' ).toBe(true)
    expect(existsSync(lock())).toBe(false)
  }, SCRIPT_TIMEOUT_MS)

  it('发布期间 develop 有新提交：第二步不动 develop，提示原因，脚本仍成功', () => {
    const r = release([], `git -C "${repo}" commit -q --allow-empty -m concurrent`)
    expect(r.code).toBe(0)
    expect(marker(r.out)).toBe('unsynced')
    expect(r.out).toContain('develop 在发布期间有新提交')
    expect(r.err).toContain('警告')
    expect(git(repo, 'log', '-1', '--format=%s', 'develop')).toBe('concurrent')
    expect(git(repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"') // 发布本身完成
  }, SCRIPT_TIMEOUT_MS)

  it('集成目录不干净：develop 不变，提示原因，发布仍完成', () => {
    writeFileSync(join(repo, 'dirty.txt'), 'x\n')
    const before = sha('develop')
    const r = release()
    expect(r.code).toBe(0)
    expect(marker(r.out)).toBe('unsynced')
    expect(r.out).toContain('不干净或正在合并')
    expect(sha('develop')).toBe(before)
    expect(git(repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"')
  }, SCRIPT_TIMEOUT_MS)

  it('集成目录正在合并（存在 MERGE_HEAD）：同样不动 develop', () => {
    git(repo, 'checkout', '-q', '-b', 'side', 'main')
    writeFileSync(join(repo, 'feature.txt'), 'other\n')
    git(repo, 'add', 'feature.txt')
    git(repo, 'commit', '-q', '-m', 'side')
    git(repo, 'checkout', '-q', 'develop')
    expect(spawnSync('git', ['merge', '--no-commit', '--no-ff', 'side'], { cwd: repo }).status).not.toBe(0) // 冲突，留下 MERGE_HEAD
    const before = sha('develop')
    const r = release()
    expect(r.code).toBe(0)
    expect(marker(r.out)).toBe('unsynced')
    expect(sha('develop')).toBe(before)
  }, SCRIPT_TIMEOUT_MS)

  it('--no-sync-develop：develop 完全不动', () => {
    const before = sha('develop')
    const r = release(['--no-sync-develop'])
    expect(r.code).toBe(0)
    expect(marker(r.out)).toBe('skipped')
    expect(sha('develop')).toBe(before)
    expect(git(repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"')
  }, SCRIPT_TIMEOUT_MS)

  it('选项可与版本参数任意顺序；未知选项拒绝', () => {
    expect(release(['--no-sync-develop', 'minor']).code).toBe(0)
    expect(git(repo, 'show', 'main:package.json')).toContain('"version": "0.2.0"')
    const bad = release(['--bogus'])
    expect(bad.code).not.toBe(0)
    expect(bad.err).toContain('未知选项')
  }, SCRIPT_TIMEOUT_MS)
})
