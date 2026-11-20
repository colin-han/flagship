import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createReleaseEnv, marker, type ReleaseEnv } from '../../helpers/releaseRepo'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/**
 * release.sh 的脚本测试（TK-85 同步 develop、TK-86 推送）：在临时仓库里真实运行脚本，
 * 检查命令用 `:` 假命令代替（不跑 install / lint / typecheck / test / build）。
 * 每次真实发布约 35 次 git 调用（机器繁忙时 20~30 秒），是最重的一类用例，所以场景合并、总共只发布 7 次；单个用例超时放宽到 4 分钟，远大于正常耗时。
 */
const T = REAL_PROCESS_TIMEOUT_MS * 8

let env: ReleaseEnv
afterEach(() => env?.dispose())
const lock = (): string => join(env.repo, '.git', 'flagship-release.lock')

describe('release.sh：同步 develop 与推送', () => {
  it(
    'develop 在集成目录检出：检查时 develop 已是合并提交 M（不含版本号）；发布后 develop == main，锁已删；首次推送新建远端 main 与 tag，不推 develop',
    () => {
      env = createReleaseEnv({ withRemote: true })
      const probe = join(env.root, 'probe.txt')
      expect(env.remoteHas('refs/heads/main')).toBe(false)
      const r = env.release([], { RELEASE_CHECK_COMMANDS: `git -C "${env.repo}" rev-parse develop > "${probe}"` })
      expect(r.code).toBe(0)
      // 第一步：检查运行时 develop 已快进到合并提交，且还没有版本号提交
      const atCheck = readFileSync(probe, 'utf8').trim()
      expect(atCheck).not.toBe(env.sha('main'))
      expect(env.git(env.repo, 'show', `${atCheck}:package.json`)).toContain('"version": "0.1.0"')
      expect(env.git(env.repo, 'rev-list', '--merges', '--count', `${atCheck}^..${atCheck}`)).toBe('1')
      // 第二步：发布后 develop == main，工作区随之更新，锁文件已删除
      expect(marker(r.out, 'FLAGSHIP_DEVELOP_SYNC')).toBe('synced')
      expect(env.sha('develop')).toBe(env.sha('main'))
      expect(env.git(env.repo, 'show', 'develop:package.json')).toContain('"version": "0.1.1"')
      expect(env.git(env.repo, 'status', '--porcelain')).toBe('')
      expect(existsSync(lock())).toBe(false)
      // 推送：新建远端 main 与 tag，develop 不推
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('pushed')
      expect(env.remoteSha('refs/heads/main')).toBe(env.sha('main'))
      expect(env.remoteSha('refs/tags/v0.1.1^{commit}')).toBe(env.sha('main'))
      expect(env.remoteHas('refs/heads/develop')).toBe(false)
    },
    T
  )

  it(
    '再发布一次：develop 已被快进，远端 main 是祖先 → 普通快进推送，新 tag 也推',
    () => {
      env = createReleaseEnv({ withRemote: true })
      expect(env.release().code).toBe(0)
      env.commitFile('more.txt', 'more')
      const r = env.release()
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('pushed')
      expect(env.remoteSha('refs/heads/main')).toBe(env.sha('main'))
      expect(env.remoteHas('refs/tags/v0.1.2')).toBe(true)
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.2"')
    },
    T
  )

  it(
    'develop 未检出（update-ref 快进）但发布期间有新提交：第二步不动 develop 并提示；FLAGSHIP_RELEASE_PUSH=0 不推送',
    () => {
      env = createReleaseEnv({ withRemote: true })
      env.git(env.repo, 'checkout', '-q', '--detach')
      // 检查阶段（第一步之后）有人往 develop 提交了新提交
      const concurrent = `c=$(git -C "${env.repo}" commit-tree -p develop -m concurrent "develop^{tree}") && git -C "${env.repo}" update-ref refs/heads/develop $c`
      const r = env.release([], { RELEASE_CHECK_COMMANDS: concurrent, FLAGSHIP_RELEASE_PUSH: '0' })
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_DEVELOP_SYNC')).toBe('unsynced')
      expect(r.out).toContain('develop 在发布期间有新提交')
      expect(r.err).toContain('警告')
      expect(env.git(env.repo, 'log', '-1', '--format=%s', 'develop')).toBe('concurrent')
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"') // 发布本身完成
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('skipped')
      expect(env.remoteHas('refs/heads/main')).toBe(false)
    },
    T
  )

  it(
    '集成目录不干净 + 远端 main 分叉：develop 不变并提示；推送被拒、不强推、退出码 3，本地发布保留，tag 不推',
    () => {
      env = createReleaseEnv({ withRemote: true })
      env.git(env.repo, 'push', '-q', 'origin', 'main:main')
      const other = join(env.root, 'other')
      env.git(env.root, 'clone', '-q', env.remote, other)
      env.git(other, 'config', 'user.email', 'o@o')
      env.git(other, 'config', 'user.name', 'o')
      writeFileSync(join(other, 'theirs.txt'), 't\n')
      env.git(other, 'add', 'theirs.txt')
      env.git(other, 'commit', '-q', '-m', 'theirs')
      env.git(other, 'push', '-q', 'origin', 'main')
      const remoteBefore = env.remoteSha('refs/heads/main')
      writeFileSync(join(env.repo, 'dirty.txt'), 'x\n')
      const developBefore = env.sha('develop')
      const r = env.release()
      expect(r.code).toBe(3)
      // develop：目录不干净，两步都不动
      expect(marker(r.out, 'FLAGSHIP_DEVELOP_SYNC')).toBe('unsynced')
      expect(marker(r.out, 'FLAGSHIP_DEVELOP_SYNC_REASON')).toContain('不干净或正在合并')
      expect(env.sha('develop')).toBe(developBefore)
      // 推送：分叉被拒
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('failed')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REASON')).toContain('不会强推')
      expect(r.err).toContain('本地发布成功，推送失败')
      expect(r.err).toContain('重试')
      expect(env.remoteSha('refs/heads/main')).toBe(remoteBefore)
      expect(env.remoteHas('refs/tags/v0.1.1')).toBe(false)
      // 本地发布已完成
      expect(marker(r.out, 'FLAGSHIP_RELEASED')).toBe('0.1.1')
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"')
      expect(env.git(env.repo, 'tag', '--list', 'v0.1.1')).toBe('v0.1.1')
    },
    T
  )

  it(
    '检查失败：main 不动、不推送；develop 停在合并提交 M（含 main 的历史、没有未发布的版本号），锁已删',
    () => {
      env = createReleaseEnv({ withRemote: true })
      const oldMain = env.sha('main')
      const r = env.release([], { RELEASE_CHECK_COMMANDS: 'false' })
      expect(r.code).not.toBe(0)
      expect(env.sha('main')).toBe(oldMain)
      expect(env.git(env.repo, 'show', 'develop:package.json')).toContain('"version": "0.1.0"')
      expect(spawnSync('git', ['merge-base', '--is-ancestor', oldMain, 'develop'], { cwd: env.repo }).status).toBe(0)
      expect(existsSync(lock())).toBe(false)
      expect(env.remoteHas('refs/heads/main')).toBe(false)
    },
    T
  )

  it(
    '--no-sync-develop --no-push（可与版本参数任意顺序）：develop 与远端都不动；未知选项拒绝',
    () => {
      env = createReleaseEnv({ withRemote: true })
      const before = env.sha('develop')
      const r = env.release(['--no-sync-develop', '--no-push', 'minor'])
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_DEVELOP_SYNC')).toBe('skipped')
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('skipped')
      expect(env.sha('develop')).toBe(before)
      expect(env.remoteHas('refs/heads/main')).toBe(false)
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.2.0"')
      const bad = env.release(['--bogus'])
      expect(bad.code).not.toBe(0)
      expect(bad.err).toContain('未知选项')
    },
    T
  )

  it(
    '--remote 指定的远端不存在：跳过推送并提示，退出码 0',
    () => {
      env = createReleaseEnv({ withRemote: true })
      const r = env.release(['--remote', 'nope'])
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('skipped')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REASON')).toContain('nope 不存在')
      expect(env.remoteHas('refs/heads/main')).toBe(false)
      expect(execFileSync('git', ['tag', '--list', 'v0.1.1'], { cwd: env.repo, encoding: 'utf8' }).trim()).toBe('v0.1.1')
    },
    T
  )
})

describe('release.sh：遗留发布分支与工具链预检（TK-161）', () => {
  const branches = (pattern: string): string[] => env.git(env.repo, 'branch', '--list', pattern, '--format=%(refname:short)').split('\n').filter(Boolean)

  it(
    '上次失败遗留的同名分支（未合入 main、未检出）：改名留档后照常发布；-failed- 分支最多保留 3 个',
    () => {
      env = createReleaseEnv({ withRemote: false })
      // 遗留分支：从 main 分出、带一个未合入 main 的提交
      env.git(env.repo, 'branch', 'release/v0.1.1', 'main')
      env.git(env.repo, 'checkout', '-q', 'release/v0.1.1')
      env.commitFile('leftover.txt', 'leftover')
      env.git(env.repo, 'checkout', '-q', 'develop')
      const leftover = env.sha('release/v0.1.1')
      // 已有 4 个更早的留档分支
      for (const ts of ['20200101000001', '20200101000002', '20200101000003', '20200101000004']) env.git(env.repo, 'branch', `release/v0.0.9-failed-${ts}`, 'main')

      const r = env.release(['--no-push'])
      expect(r.code).toBe(0)
      expect(r.out).toContain('上次失败的发布遗留')
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"')
      const failed = branches('release/*-failed-*')
      expect(failed).toHaveLength(3)
      // 刚留档的那个（时间戳最新）还在，指向原遗留提交；最老的两个被清理
      const mine = failed.find((b) => b.startsWith('release/v0.1.1-failed-'))
      expect(mine && env.sha(mine)).toBe(leftover)
      expect(failed).toContain('release/v0.0.9-failed-20200101000004')
      expect(failed).toContain('release/v0.0.9-failed-20200101000003')
      expect(failed).not.toContain('release/v0.0.9-failed-20200101000001')
      // 成功发布后发布分支本身仍按原逻辑保留
      expect(branches('release/v0.1.1')).toEqual(['release/v0.1.1'])
    },
    T
  )

  it(
    '同名分支已合入 main 或被 worktree 检出：报错退出，不改名、不动 main',
    () => {
      env = createReleaseEnv({ withRemote: false })
      const mainBefore = env.sha('main')
      env.git(env.repo, 'branch', 'release/v0.1.1', 'main') // 已合入 main（就是 main 本身）
      const merged = env.release(['--no-push'])
      expect(merged.code).not.toBe(0)
      expect(merged.err).toContain('已合入 main')
      expect(branches('release/v0.1.1')).toEqual(['release/v0.1.1'])
      expect(branches('release/*-failed-*')).toEqual([])

      env.git(env.repo, 'branch', '-D', 'release/v0.1.1')
      env.git(env.repo, 'branch', 'release/v0.1.1', 'main')
      env.git(env.repo, 'checkout', '-q', 'release/v0.1.1')
      env.commitFile('leftover.txt', 'leftover')
      env.git(env.repo, 'checkout', '-q', 'develop')
      env.git(env.repo, 'worktree', 'add', '-q', join(env.root, 'wt-release'), 'release/v0.1.1')
      const checkedOut = env.release(['--no-push'])
      expect(checkedOut.code).not.toBe(0)
      expect(checkedOut.err).toContain('已在某个 worktree 检出')
      expect(branches('release/*-failed-*')).toEqual([])
      expect(env.sha('main')).toBe(mainBefore)
    },
    T
  )

  it(
    '本机 C 工具链无法链接：立即失败并给出可操作的提示，不创建任何发布分支',
    () => {
      env = createReleaseEnv({ withRemote: false })
      const r = env.release(['--no-push'], { FLAGSHIP_RELEASE_SKIP_TOOLCHAIN_CHECK: '', FLAGSHIP_RELEASE_CC: 'false' })
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('C 工具链无法编译并链接')
      expect(r.err).toContain('xcode-select')
      expect(branches('release/*')).toEqual([])
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.0"')
    },
    T
  )
})

describe('release.sh：验证标记（TK-228）', () => {
  it(
    '全部检查通过后写 <git common dir>/flagship-verified/<发布提交 sha>，只保留最近 20 个；检查失败不写',
    () => {
      env = createReleaseEnv({ withRemote: false })
      const dir = join(env.repo, '.git', 'flagship-verified')
      execFileSync('mkdir', ['-p', dir])
      for (let i = 0; i < 25; i++) {
        const f = join(dir, `old${String(i).padStart(2, '0')}`)
        writeFileSync(f, 'x')
        execFileSync('touch', ['-t', `2020010100${String(i).padStart(2, '0')}`, f])
      }
      const bad = env.release([], { RELEASE_CHECK_COMMANDS: 'false' })
      expect(bad.code).not.toBe(0)
      expect(existsSync(join(dir, env.sha('develop')))).toBe(false)
      const r = env.release([])
      expect(r.code).toBe(0)
      const marker = join(dir, env.sha('main'))
      expect(existsSync(marker)).toBe(true)
      expect(readFileSync(marker, 'utf8')).toContain('release.sh')
      expect(execFileSync('ls', [dir], { encoding: 'utf8' }).trim().split('\n')).toHaveLength(20)
    },
    T
  )
})
