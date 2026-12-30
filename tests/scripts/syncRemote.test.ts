import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../helpers/timeouts'

/**
 * sync-remote.sh 的脚本测试（D-3 定期同步远端）：在临时仓库里真实运行脚本。
 * 环境：bare 远端（origin）+ 一个 clone 模拟主工作目录（develop 检出、main 未检出）。
 * 远端上的新提交用 commit-tree + push 产生，不碰本地分支。
 * 每个用例的初始环境完全一致（TK-83）：只建一次模板，各用例整目录拷贝再改远端路径，
 * 省去每个用例 14 次初始化 git（进程数守护见 tests/helpers/processLimit.ts）。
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
  sync: (args?: string[], extraEnv?: Record<string, string>) => { code: number; out: string; err: string }
  dispose: () => void
}

/** 模板环境（TK-83）：与每个用例开工时完全一致，只建一次；远端以绝对路径记在模板根下。 */
let template: { root: string; remote: string } | undefined
function ensureTemplate(): { root: string; remote: string } {
  if (template) return template
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fl-sync-tpl-')))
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
  template = { root, remote }
  return template
}

function createSyncEnv(): SyncEnv {
  const tpl = ensureTemplate()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fl-sync-')))
  const repo = join(root, 'repo')
  const remote = join(root, 'origin.git')
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  // 整目录拷贝模板（不用起 git）：远端引用、用户配置、检出状态都随目录带过来
  cpSync(tpl.root, root, { recursive: true, preserveTimestamps: true })
  // repo/.git/config 里的 origin 还指向模板的远端：纯文本替换成本用例的远端路径
  const configFile = join(repo, '.git', 'config')
  writeFileSync(configFile, readFileSync(configFile, 'utf8').split(tpl.remote).join(remote))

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
  const sync = (args: string[] = [], extraEnv: Record<string, string> = {}): { code: number; out: string; err: string } => {
    const r = spawnSync('bash', [SCRIPT, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, FLAGSHIP_SYNC_RETRY_SEC: '0.1', ...extraEnv } })
    return { code: r.status ?? -1, out: r.stdout, err: r.stderr }
  }
  return { root, repo, remote, git, sha: (ref) => git(repo, 'rev-parse', ref), advanceRemote, commitLocal, sync, dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
}

/** 取脚本输出里的标记行内容：SYNC_ISSUE=<值> 或 SYNC_OK <值>（SYNC_OK 与值之间是空格） */
const marker = (out: string, key: string): string => new RegExp(`^${key}[= ](.*)$`, 'm').exec(out)?.[1] ?? ''

let env: SyncEnv
afterEach(() => env?.dispose())
afterAll(() => {
  if (template) rmSync(template.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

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

describe('develop 对齐 main（本机看板 TK-81 / D-13）', () => {
  /** 在远端把 main 推进到包含 develop 的历史（develop 的子提交，同 tree）：让 develop 成为 main 的祖先 */
  const advanceMainOver = (env: SyncEnv, messages: string[]): void => {
    let parent = env.git(env.repo, 'rev-parse', 'origin/develop')
    for (const message of messages) {
      const tree = env.git(env.repo, 'rev-parse', `${parent}^{tree}`)
      parent = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', message], { cwd: env.repo, encoding: 'utf8' }).trim()
    }
    env.git(env.repo, 'push', '-q', 'origin', `${parent}:refs/heads/main`)
  }

  it(
    'develop 是 main 的祖先且落后：同步后 develop 与 main 同一提交，updated 带 develop，输出对齐标记',
    () => {
      env = createSyncEnv()
      // 远端 main 推进到 develop 之上（模拟另一台机器发布后远端 develop 不跟随）
      advanceMainOver(env, ['release step 1', 'release step 2'])
      expect(env.git(env.repo, 'merge-base', '--is-ancestor', 'develop', 'origin/main')).toBe('')
      const r = env.sync()
      expect(r.code).toBe(0)
      expect(marker(r.out, 'SYNC_OK')).toBe('updated=main,develop skipped=develop')
      expect(r.out.split('\n')).toContain('DEVELOP_SYNCED_TO_MAIN=1')
      expect(env.sha('develop')).toBe(env.sha('main'))
      // 检出的目录随之更新
      expect(env.git(env.repo, 'status', '--porcelain')).toBe('')
      expect(existsSync(join(env.repo, 'feature.txt'))).toBe(true)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    'develop 领先 main（本机有新提交）：develop 不动，没有对齐标记，退出码 0',
    () => {
      env = createSyncEnv()
      const before = env.sha('develop')
      const r = env.sync()
      expect(r.code).toBe(0)
      expect(marker(r.out, 'SYNC_OK')).toBe('updated=none skipped=main,develop')
      expect(r.out.split('\n')).not.toContain('DEVELOP_SYNCED_TO_MAIN=1')
      expect(r.out).not.toContain('DEVELOP_SYNC=')
      expect(env.sha('develop')).toBe(before)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    'develop 被检出且工作区不干净：main 照常更新，develop 不动，输出跳过原因，退出码 0',
    () => {
      env = createSyncEnv()
      advanceMainOver(env, ['release step 1'])
      writeFileSync(join(env.repo, 'dirty.txt'), 'uncommitted\n')
      const before = { main: env.sha('main'), develop: env.sha('develop') }
      const r = env.sync()
      expect(r.code).toBe(0)
      expect(marker(r.out, 'SYNC_OK')).toBe('updated=main skipped=develop')
      expect(marker(r.out, 'DEVELOP_SYNC')).toContain('skipped-dirty')
      expect(marker(r.out, 'DEVELOP_SYNC')).toContain('未提交改动')
      expect(env.sha('main')).not.toBe(before.main)
      expect(env.sha('develop')).toBe(before.develop)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    'develop 没有被任何 worktree 检出：对齐走 update-ref，两者指向同一提交',
    () => {
      env = createSyncEnv()
      // repo 改停在 main：develop 不再被任何 worktree 检出
      env.git(env.repo, 'switch', '-q', 'main')
      advanceMainOver(env, ['release step 1'])
      const r = env.sync()
      expect(r.code).toBe(0)
      expect(r.out.split('\n')).toContain('DEVELOP_SYNCED_TO_MAIN=1')
      expect(env.sha('develop')).toBe(env.sha('main'))
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})

/** 假 git 包装（本机看板 TK-44）：git fetch 第 N 次调用按 FAKE_FETCH_FAIL_ON 失败并输出预设 stderr，其余命令转交真 git。 */
function createFakeGit(root: string, { failOn, stderr }: { failOn: number[]; stderr: string }): { pathEnv: { PATH: string; FAKE_FETCH_COUNT: string; FAKE_FETCH_FAIL_ON: string; FAKE_FETCH_STDERR: string; FAKE_REAL_GIT: string }; calls: () => number } {
  const bin = join(root, 'fake-bin')
  const count = join(root, 'fetch-calls')
  mkdirSync(bin, { recursive: true })
  writeFileSync(count, '0')
  // 真 git 的绝对路径：此时还没前置假 git 的 PATH，command -v 拿到的就是真 git
  const real = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  const realBin = join(root, 'real-git')
  writeFileSync(realBin, `#!/bin/sh\nexec "${real}" "$@"\n`)
  chmodSync(realBin, 0o755)
  writeFileSync(
    join(bin, 'git'),
    `#!/usr/bin/env bash\nif [ "$1" = "fetch" ]; then\n  n=$(cat "$FAKE_FETCH_COUNT" 2>/dev/null || echo 0)\n  n=$((n+1))\n  echo "$n" > "$FAKE_FETCH_COUNT"\n  case ",\${FAKE_FETCH_FAIL_ON:-}," in *",$n,"*) printf '%s\\n' "$FAKE_FETCH_STDERR" >&2; exit 1 ;; esac\nfi\nexec "$FAKE_REAL_GIT" "$@"\n`
  )
  chmodSync(join(bin, 'git'), 0o755)
  return {
    pathEnv: { PATH: `${bin}:${process.env.PATH ?? ''}`, FAKE_FETCH_COUNT: count, FAKE_FETCH_FAIL_ON: failOn.join(','), FAKE_FETCH_STDERR: stderr, FAKE_REAL_GIT: realBin },
    calls: () => Number(readFileSync(count, 'utf8').trim() || '0')
  }
}

describe('fetch 失败的分类 / 重试 / 脱敏（本机看板 TK-44）', () => {
  it(
    '认证类报错：SYNC_ISSUE=fetch-auth 附脱敏报错，不重试（fetch 恰好 1 次）',
    () => {
      env = createSyncEnv()
      const before = env.sha('develop')
      const fake = createFakeGit(env.root, { failOn: [1, 2], stderr: 'git@github.com: Permission denied (publickey).' })
      const r = env.sync([], fake.pathEnv)
      expect(r.code).toBe(2)
      expect(marker(r.out, 'SYNC_ISSUE')).toContain('fetch-auth')
      expect(r.out).toContain('认证失败')
      expect(r.out).toContain('Permission denied (publickey)')
      expect(fake.calls()).toBe(1) // 认证失败不重试
      expect(env.sha('develop')).toBe(before)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '网络类报错、重试成功：SYNC_OK 且带 RETRIED=1，分支照常快进，fetch 恰好 2 次',
    () => {
      env = createSyncEnv()
      env.advanceRemote('main', 'remote-main')
      const before = env.sha('main')
      const fake = createFakeGit(env.root, { failOn: [1], stderr: 'fatal: Could not resolve host: example.invalid' })
      const r = env.sync([], fake.pathEnv)
      expect(r.code).toBe(0)
      expect(marker(r.out, 'SYNC_OK')).toContain('updated=main')
      expect(r.out.split('\n')).toContain('RETRIED=1')
      expect(fake.calls()).toBe(2)
      expect(env.sha('main')).not.toBe(before) // 重试成功后照常快进
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '网络类报错、重试仍失败：SYNC_ISSUE=fetch-network，fetch 恰好 2 次',
    () => {
      env = createSyncEnv()
      const before = env.sha('develop')
      const fake = createFakeGit(env.root, { failOn: [1, 2], stderr: 'fatal: Failed to connect to example.invalid port 443: Operation timed out' })
      const r = env.sync([], fake.pathEnv)
      expect(r.code).toBe(2)
      expect(marker(r.out, 'SYNC_ISSUE')).toContain('fetch-network')
      expect(r.out).toContain('Operation timed out')
      expect(fake.calls()).toBe(2)
      expect(env.sha('develop')).toBe(before)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '其他报错：SYNC_ISSUE=fetch-failed 附原文，不重试',
    () => {
      env = createSyncEnv()
      const fake = createFakeGit(env.root, { failOn: [1], stderr: 'fatal: something weird happened here' })
      const r = env.sync([], fake.pathEnv)
      expect(r.code).toBe(2)
      expect(marker(r.out, 'SYNC_ISSUE')).toContain('fetch-failed')
      expect(r.out).toContain('something weird happened here')
      expect(fake.calls()).toBe(1)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '报错里带 URL 用户名密码：输出不出现密码，整段替换为 ***',
    () => {
      env = createSyncEnv()
      const fake = createFakeGit(env.root, { failOn: [1], stderr: "fatal: repository 'https://user:secret123@host.example.invalid/repo.git/' not found" })
      const r = env.sync([], fake.pathEnv)
      expect(r.code).toBe(2)
      expect(r.out).not.toContain('secret123')
      expect(r.out).toContain('https://***@host.example.invalid')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it('REMOTE_URL 在成功与失败时都输出（脱敏后的远端地址）', () => {
    env = createSyncEnv()
    const ok = env.sync()
    expect(ok.code).toBe(0)
    expect(/^REMOTE_URL=.+$/m.test(ok.out)).toBe(true)
    const bad = env.sync(['--remote', 'nonexistent-remote'])
    expect(bad.code).toBe(2)
    expect(/^REMOTE_URL=/m.test(bad.out)).toBe(true)
  })
})
