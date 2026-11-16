import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/** 每个用例要跑完整的 release.sh（约 40 次 git 调用），机器繁忙时远超单个进程用例的超时 */
const SCRIPT_TIMEOUT_MS = REAL_PROCESS_TIMEOUT_MS * 4
const SCRIPT = resolve(__dirname, '../../../scripts/release.sh')

let root: string
let repo: string
let remote: string

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const sha = (ref: string): string => git(repo, 'rev-parse', ref)
const remoteSha = (ref: string): string => git(remote, 'rev-parse', '--verify', '--quiet', ref)
const remoteHas = (ref: string): boolean => spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: remote }).status === 0

/** 临时仓库 + 本地 bare 仓库当 origin：main（v0.1.0）与领先一个提交的 develop（仓库根检出 develop）。 */
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fl-relpush-')))
  repo = join(root, 'repo')
  remote = join(root, 'remote.git')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 't@t')
  git(repo, 'config', 'user.name', 't')
  copyFileSync(SCRIPT, join(repo, 'scripts', 'release.sh'))
  writeFileSync(join(repo, 'package.json'), '{\n  "name": "x",\n  "version": "0.1.0"\n}\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'init')
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'checkout', '-q', '-b', 'develop')
  writeFileSync(join(repo, 'feature.txt'), 'f\n')
  git(repo, 'add', 'feature.txt')
  git(repo, 'commit', '-q', '-m', 'feat')
}, SCRIPT_TIMEOUT_MS)
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

function release(args: string[] = [], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = spawnSync('bash', ['scripts/release.sh', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, RELEASE_CHECK_COMMANDS: ':', ...env } })
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr }
}
const marker = (out: string, key = 'FLAGSHIP_PUSH'): string => new RegExp(`^${key}=(.*)$`, 'm').exec(out)?.[1] ?? ''

describe('release.sh 推送 main 与 tag（TK-86）', () => {
  it('首次推送新建远端 main 与 tag；再发布一次是普通快进推送；develop 不会被推送', () => {
    expect(remoteHas('refs/heads/main')).toBe(false)
    const r1 = release()
    expect(r1.code).toBe(0)
    expect(marker(r1.out)).toBe('pushed')
    expect(remoteSha('refs/heads/main')).toBe(sha('main'))
    expect(remoteSha('refs/tags/v0.1.1^{commit}')).toBe(sha('main'))
    expect(remoteHas('refs/heads/develop')).toBe(false)
    // develop（已与 main 一致）再来一个新提交，发布第二次
    writeFileSync(join(repo, 'more.txt'), 'm\n')
    git(repo, 'add', 'more.txt')
    git(repo, 'commit', '-q', '-m', 'more')
    const r2 = release()
    expect(r2.code).toBe(0)
    expect(marker(r2.out)).toBe('pushed')
    expect(remoteSha('refs/heads/main')).toBe(sha('main'))
    expect(remoteHas('refs/tags/v0.1.2')).toBe(true)
  }, SCRIPT_TIMEOUT_MS)

  it('远端 main 分叉（被别人更新过）：拒绝推送、不强推，本地发布保留，退出码 3，tag 不推', () => {
    // 先把 main 推上去，再由"别人"在远端 main 上加一个本地没有的提交
    git(repo, 'push', '-q', 'origin', 'main:main')
    const other = join(root, 'other')
    git(root, 'clone', '-q', remote, other)
    git(other, 'config', 'user.email', 'o@o')
    git(other, 'config', 'user.name', 'o')
    writeFileSync(join(other, 'theirs.txt'), 't\n')
    git(other, 'add', 'theirs.txt')
    git(other, 'commit', '-q', '-m', 'theirs')
    git(other, 'push', '-q', 'origin', 'main')
    const remoteBefore = remoteSha('refs/heads/main')
    const r = release()
    expect(r.code).toBe(3)
    expect(marker(r.out)).toBe('failed')
    expect(marker(r.out, 'FLAGSHIP_PUSH_REASON')).toContain('不会强推')
    expect(r.err).toContain('本地发布成功，推送失败')
    expect(r.err).toContain('重试')
    expect(remoteSha('refs/heads/main')).toBe(remoteBefore) // 远端没被改动
    expect(remoteHas('refs/tags/v0.1.1')).toBe(false)
    expect(git(repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"') // 本地发布已完成
    expect(git(repo, 'tag', '--list', 'v0.1.1')).toBe('v0.1.1')
    expect(marker(r.out, 'FLAGSHIP_RELEASED')).toBe('0.1.1')
  }, SCRIPT_TIMEOUT_MS)

  it('--no-push 与 FLAGSHIP_RELEASE_PUSH=0：不推送，远端保持为空', () => {
    const a = release(['--no-push'])
    expect(a.code).toBe(0)
    expect(marker(a.out)).toBe('skipped')
    expect(remoteHas('refs/heads/main')).toBe(false)
    writeFileSync(join(repo, 'more.txt'), 'm\n')
    git(repo, 'add', 'more.txt')
    git(repo, 'commit', '-q', '-m', 'more')
    const b = release([], { FLAGSHIP_RELEASE_PUSH: '0' })
    expect(b.code).toBe(0)
    expect(marker(b.out)).toBe('skipped')
    expect(remoteHas('refs/heads/main')).toBe(false)
    expect(remoteHas('refs/tags/v0.1.2')).toBe(false)
  }, SCRIPT_TIMEOUT_MS)

  it('远端不存在：跳过并提示，退出码 0；--remote 可指定其他远端', () => {
    const none = release(['--remote', 'nope'])
    expect(none.code).toBe(0)
    expect(marker(none.out)).toBe('skipped')
    expect(marker(none.out, 'FLAGSHIP_PUSH_REASON')).toContain('nope 不存在')
    expect(remoteHas('refs/heads/main')).toBe(false)
    // 另一个远端
    const other = join(root, 'other.git')
    git(root, 'init', '-q', '--bare', '-b', 'main', other)
    git(repo, 'remote', 'add', 'backup', other)
    writeFileSync(join(repo, 'more.txt'), 'm\n')
    git(repo, 'add', 'more.txt')
    git(repo, 'commit', '-q', '-m', 'more')
    const ok = release(['--remote', 'backup'])
    expect(ok.code).toBe(0)
    expect(marker(ok.out)).toBe('pushed')
    expect(git(other, 'rev-parse', 'refs/heads/main')).toBe(sha('main'))
    expect(remoteHas('refs/heads/main')).toBe(false) // origin 没被推
  }, SCRIPT_TIMEOUT_MS)

  it('推送失败（远端不可用）：退出码 3、提示重试命令，本地发布完成', () => {
    git(repo, 'remote', 'set-url', 'origin', join(root, 'does-not-exist.git'))
    const r = release()
    expect(r.code).toBe(3)
    expect(marker(r.out)).toBe('failed')
    expect(marker(r.out, 'FLAGSHIP_PUSH_REASON')).toContain('推送 main 失败')
    expect(r.err).toContain('git push origin main v0.1.1')
    expect(git(repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"')
  }, SCRIPT_TIMEOUT_MS)
})
