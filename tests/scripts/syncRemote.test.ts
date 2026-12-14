import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../helpers/timeouts'

/**
 * sync-remote.sh 的脚本测试（D-3 定期同步远端）：在临时仓库里真实运行脚本。
 * 环境：bare 远端（origin）+ 一个 clone 模拟集成目录（develop 检出、main 未检出）。
 * 远端上的新提交用 commit-tree + push 产生，不碰本地分支。
 */
const SCRIPT = resolve(__dirname, '../../scripts/sync-remote.sh')

interface SyncEnv {
  root: string
  repo: string
  remote: string
  git: (cwd: string, ...args: string[]) => string
  sha: (ref: string) => string
  /** 远端分支前进一个提交（只动远端，不动本地） */
  advanceRemote: (branch: string, message: string) => void
  /** 在本地 repo 的 develop 上提交一个新文件（制造本地领先 / 分叉） */
  commitLocal: (name: string, message: string) => void
  sync: (args?: string[]) => { code: number; out: string; err: string }
  dispose: () => void
}

function createSyncEnv(): SyncEnv {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fl-sync-')))
  const repo = join(root, 'repo')
  const remote = join(root, 'origin.git')
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 't@t')
  git(repo, 'config', 'user.name', 't')
  writeFileSync(join(repo, 'base.txt'), 'base\n')
  git(repo, 'add', 'base.txt')
  git(repo, 'commit', '-q', '-m', 'base')
  git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'switch', '-q', '-c', 'develop')
  writeFileSync(join(repo, 'feature.txt'), 'feat\n')
  git(repo, 'add', 'feature.txt')
  git(repo, 'commit', '-q', '-m', 'feat')
  git(repo, 'push', '-q', '-u', 'origin', 'develop')
  git(repo, 'switch', '-q', 'main')
  git(repo, 'switch', '-q', 'develop')

  const advanceRemote = (branch: string, message: string): void => {
    const tree = git(repo, 'rev-parse', `${branch}^{tree}`)
    const parent = git(repo, 'rev-parse', branch)
    const c = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', message], { cwd: repo, encoding: 'utf8' }).trim()
    git(repo, 'push', '-q', 'origin', `${c}:refs/heads/${branch}`)
  }
  const commitLocal = (name: string, message: string): void => {
    writeFileSync(join(repo, name), `${message}\n`)
    git(repo, 'add', name)
    git(repo, 'commit', '-q', '-m', message)
  }
  const sync = (args: string[] = []): { code: number; out: string; err: string } => {
    const r = spawnSync('bash', [SCRIPT, ...args], { cwd: repo, encoding: 'utf8' })
    return { code: r.status ?? -1, out: r.stdout, err: r.stderr }
  }
  return { root, repo, remote, git, sha: (ref) => git(repo, 'rev-parse', ref), advanceRemote, commitLocal, sync, dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
}

/** 取脚本输出里的标记行内容：SYNC_ISSUE=<值> 或 SYNC_OK <值>（SYNC_OK 与值之间是空格） */
const marker = (out: string, key: string): string => new RegExp(`^${key}[= ](.*)$`, 'm').exec(out)?.[1] ?? ''

let env: SyncEnv
afterEach(() => env?.dispose())

describe('sync-remote.sh', () => {
  it('脚本全文不含 push / reset --hard / clean / checkout / branch -D', () => {
    const src = readFileSync(SCRIPT, 'utf8')
    for (const banned of ['push', 'reset --hard', 'clean', 'checkout', 'branch -D']) {
      expect(src.includes(banned), `脚本不应包含 "${banned}"`).toBe(false)
    }
  })

  it('两个分支都已最新：SYNC_OK updated=none skipped=main,develop，引用不变', () => {
    env = createSyncEnv()
    const before = { main: env.sha('main'), develop: env.sha('develop') }
    const r = env.sync()
    expect(r.code).toBe(0)
    expect(marker(r.out, 'SYNC_OK')).toBe('updated=none skipped=main,develop')
    expect(env.sha('main')).toBe(before.main)
    expect(env.sha('develop')).toBe(before.develop)
  })

  it(
    '两个分支都可快进：检出的 develop 走 merge，未检出的 main 走 update-ref，SYNC_OK updated=main,develop',
    () => {
      env = createSyncEnv()
      const rMain = env.sha('main')
      const rDev = env.sha('develop')
      env.advanceRemote('main', 'remote-main')
      env.advanceRemote('develop', 'remote-develop')
      const r = env.sync()
      expect(r.code).toBe(0)
      expect(marker(r.out, 'SYNC_OK')).toBe('updated=main,develop skipped=none')
      expect(env.sha('main')).not.toBe(rMain)
      expect(env.git(env.repo, 'merge-base', '--is-ancestor', `${rMain}`, 'main')).toBe('')
      expect(env.sha('develop')).not.toBe(rDev)
      expect(env.git(env.repo, 'merge-base', '--is-ancestor', `${rDev}`, 'develop')).toBe('')
      // 检出的目录随之更新到新提交
      expect(env.git(env.repo, 'status', '--porcelain')).toBe('')
      expect(existsSync(join(env.repo, 'base.txt'))).toBe(true)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it('develop 分叉：SYNC_ISSUE=diverged-develop 退出码 2，可快进的 main 也一并不动', () => {
    env = createSyncEnv()
    env.advanceRemote('main', 'remote-main')
    env.advanceRemote('develop', 'remote-develop')
    env.commitLocal('local-only.txt', 'local')
    const before = { main: env.sha('main'), develop: env.sha('develop') }
    const r = env.sync()
    expect(r.code).toBe(2)
    expect(marker(r.out, 'SYNC_ISSUE')).toContain('diverged-develop')
    expect(env.sha('main')).toBe(before.main)
    expect(env.sha('develop')).toBe(before.develop)
  })

  it('检出的 develop 工作区不干净：SYNC_ISSUE=dirty-develop 退出码 2，引用不变', () => {
    env = createSyncEnv()
    env.advanceRemote('develop', 'remote-develop')
    writeFileSync(join(env.repo, 'dirty.txt'), 'uncommitted\n')
    const before = env.sha('develop')
    const r = env.sync()
    expect(r.code).toBe(2)
    expect(marker(r.out, 'SYNC_ISSUE')).toContain('dirty-develop')
    expect(env.sha('develop')).toBe(before)
  })

  it('发布锁存在：SYNC_ISSUE=release-running 退出码 2，不做任何事', () => {
    env = createSyncEnv()
    env.advanceRemote('develop', 'remote-develop')
    const lock = join(env.repo, '.git', 'flagship-release.lock')
    writeFileSync(lock, 'release running\n')
    const before = env.sha('develop')
    const r = env.sync()
    expect(r.code).toBe(2)
    expect(marker(r.out, 'SYNC_ISSUE')).toContain('release-running')
    expect(env.sha('develop')).toBe(before)
    expect(existsSync(lock)).toBe(true)
  })

  it('artifact 锁存在：SYNC_ISSUE=artifact-lock 退出码 2，不做任何事', () => {
    env = createSyncEnv()
    env.advanceRemote('develop', 'remote-develop')
    const lock = join(env.repo, '.git', 'flagship-artifact.lock')
    writeFileSync(lock, 'app writing docs\n')
    const before = env.sha('develop')
    const r = env.sync()
    expect(r.code).toBe(2)
    expect(marker(r.out, 'SYNC_ISSUE')).toContain('artifact-lock')
    expect(env.sha('develop')).toBe(before)
    expect(existsSync(lock)).toBe(true)
  })

  it('远端缺 develop 分支：跳过它，其余分支照常处理，skipped 里列出', () => {
    env = createSyncEnv()
    env.git(env.remote, 'update-ref', '-d', 'refs/heads/develop')
    env.advanceRemote('main', 'remote-main')
    const before = env.sha('develop')
    const r = env.sync()
    expect(r.code).toBe(0)
    expect(marker(r.out, 'SYNC_OK')).toBe('updated=main skipped=develop')
    expect(env.sha('develop')).toBe(before)
  })

  it('远端不可用（fetch 失败）：SYNC_ISSUE=fetch-failed 退出码 2，引用不变', () => {
    env = createSyncEnv()
    const before = env.sha('develop')
    const r = env.sync(['--remote', 'nonexistent-remote'])
    expect(r.code).toBe(2)
    expect(marker(r.out, 'SYNC_ISSUE')).toContain('fetch-failed')
    expect(env.sha('develop')).toBe(before)
  })
})
