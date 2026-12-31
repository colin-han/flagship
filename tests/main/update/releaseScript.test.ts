import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createReleaseEnv, marker, type ReleaseEnv } from '../../helpers/releaseRepo'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/**
 * release.sh 的脚本测试（TK-85 同步 develop、TK-86 推送）：在临时仓库里真实运行脚本，
 * 检查命令用 `:` 假命令代替（不跑 install / lint / typecheck / test / build）。
 * 每次真实发布约 35 次 git 调用（机器繁忙时 20~30 秒），是最重的一类用例，所以场景合并、总共只发布 11 次；单个用例超时放宽到 4 分钟，远大于正常耗时。
 */
const T = REAL_PROCESS_TIMEOUT_MS * 8

let env: ReleaseEnv
afterEach(() => env?.dispose())
const lock = (): string => join(env.repo, '.git', 'flagship-release.lock')

describe('release.sh：同步 develop 与推送', () => {
  it(
    'develop 在主工作目录检出：检查时 develop 已是合并提交 M（不含版本号）；发布后 develop == main，锁已删；首次推送新建远端 main 与 tag，不推 develop',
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
    '主工作目录不干净 + fetch 之后远端 main 又被别人更新（竞态）：develop 不变并提示；推送被拒、不强推、退出码 3，本地发布保留，tag 不推',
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
      const remoteBefore = env.remoteSha('refs/heads/main')
      writeFileSync(join(env.repo, 'dirty.txt'), 'x\n')
      const developBefore = env.sha('develop')
      // 发布已 fetch 过之后（检查阶段）别人才推送：模拟 fetch 与 push 之间的竞态
      const r = env.release([], { RELEASE_CHECK_COMMANDS: `git -C "${other}" push -q origin main` })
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
      expect(env.remoteSha('refs/heads/main')).not.toBe(remoteBefore)
      expect(env.remoteSha('refs/heads/main')).toBe(env.git(other, 'rev-parse', 'HEAD'))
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
      expect(marker(r.out, 'FLAGSHIP_PUSH_REMOTES')).toBe('')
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
    '默认推送到全部远端：origin 与 github 都收到 main 与 tag，FLAGSHIP_PUSH_REMOTES 按名字排序列出（github 在 origin 之前）',
    () => {
      env = createReleaseEnv({ withRemote: true, secondRemote: true })
      const r = env.release()
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('pushed')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REASON')).toBe('')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REMOTES')).toBe('github:pushed,origin:pushed')
      for (const [has, sha] of [
        [env.remoteHas, env.remoteSha],
        [env.remote2Has, env.remote2Sha]
      ] as const) {
        expect(sha('refs/heads/main')).toBe(env.sha('main'))
        expect(sha('refs/tags/v0.1.1^{commit}')).toBe(env.sha('main'))
        expect(has('refs/heads/develop')).toBe(false)
      }
      expect(r.out).toContain('github 已推送；origin 已推送')
    },
    T
  )

  it(
    '一个远端 main 在 fetch 之后被别人更新（竞态）：该远端失败、另一个仍推送成功；退出码 3，REASON 指明远端，REMOTES 逐个列出，并逐个远端提示重试',
    () => {
      env = createReleaseEnv({ withRemote: true, secondRemote: true })
      // 先让两个远端都有 main，再让 github 被别人更新
      env.git(env.repo, 'push', '-q', 'origin', 'main:main')
      env.git(env.repo, 'push', '-q', 'github', 'main:main')
      const other = join(env.root, 'other')
      env.git(env.root, 'clone', '-q', env.remote2, other)
      env.git(other, 'config', 'user.email', 'o@o')
      env.git(other, 'config', 'user.name', 'o')
      writeFileSync(join(other, 'theirs.txt'), 't\n')
      env.git(other, 'add', 'theirs.txt')
      env.git(other, 'commit', '-q', '-m', 'theirs')
      const githubBefore = env.remote2Sha('refs/heads/main')
      const r = env.release([], { RELEASE_CHECK_COMMANDS: `git -C "${other}" push -q origin main` })
      expect(r.code).toBe(3)
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('failed')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REASON')).toMatch(/^github：.*不会强推/)
      expect(marker(r.out, 'FLAGSHIP_PUSH_REASON')).not.toContain('origin')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REMOTES')).toBe('github:failed,origin:pushed')
      // github 保持别人推上去的版本、没收到 tag；origin 正常收到
      expect(env.remote2Sha('refs/heads/main')).not.toBe(githubBefore)
      expect(env.remote2Sha('refs/heads/main')).toBe(env.git(other, 'rev-parse', 'HEAD'))
      expect(env.remote2Has('refs/tags/v0.1.1')).toBe(false)
      expect(env.remoteSha('refs/heads/main')).toBe(env.sha('main'))
      expect(env.remoteHas('refs/tags/v0.1.1')).toBe(true)
      expect(r.err).toContain('git push github main v0.1.1')
      expect(r.err).not.toContain('git push origin')
      // 本地发布保留
      expect(marker(r.out, 'FLAGSHIP_RELEASED')).toBe('0.1.1')
    },
    T
  )

  it(
    '--remote 可重复、只推指定的远端；没指定的远端不动',
    () => {
      env = createReleaseEnv({ withRemote: true, secondRemote: true })
      const r = env.release(['--remote', 'github'])
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('pushed')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REMOTES')).toBe('github:pushed')
      expect(env.remote2Sha('refs/heads/main')).toBe(env.sha('main'))
      expect(env.remoteHas('refs/heads/main')).toBe(false)
      expect(env.remoteHas('refs/tags/v0.1.1')).toBe(false)
      // 重复指定两个：都推（顺序按给定，重复的去重）
      env.commitFile('more.txt', 'more')
      const both = env.release(['--remote', 'origin', '--remote', 'github', '--remote', 'origin'])
      expect(both.code).toBe(0)
      expect(marker(both.out, 'FLAGSHIP_PUSH_REMOTES')).toBe('origin:pushed,github:pushed')
      expect(env.remoteSha('refs/heads/main')).toBe(env.sha('main'))
    },
    T
  )

  it(
    '--remote 指定了不存在的远端：发布开始前报错退出，什么都不动（main / tag / 发布临时分支 / 远端）',
    () => {
      env = createReleaseEnv({ withRemote: true, secondRemote: true })
      const mainBefore = env.sha('main')
      const r = env.release(['--remote', 'github', '--remote', 'nope'])
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('远端 nope 不存在')
      expect(env.sha('main')).toBe(mainBefore)
      expect(env.git(env.repo, 'tag', '--list')).toBe('')
      expect(env.git(env.repo, 'branch', '--list', 'release/*')).toBe('')
      expect(env.remote2Has('refs/heads/main')).toBe(false)
      // --no-push 时不检查远端
      expect(env.release(['--no-push', '--remote', 'nope'], { RELEASE_CHECK_COMMANDS: 'false' }).err).not.toContain('远端 nope 不存在')
    },
    T
  )

  it(
    '仓库没有任何远端：skipped，不输出 REMOTES，退出码 0',
    () => {
      env = createReleaseEnv({ withRemote: false })
      const r = env.release()
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('skipped')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REASON')).toContain('没有配置远端')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REMOTES')).toBe('')
      expect(env.git(env.repo, 'tag', '--list', 'v0.1.1')).toBe('v0.1.1')
    },
    T
  )
})

describe('release.sh：遗留发布临时分支与工具链预检（TK-161）', () => {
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
      expect(r.out).toContain('上次失败遗留的发布临时分支')
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"')
      const failed = branches('release/*-failed-*')
      expect(failed).toHaveLength(3)
      // 刚留档的那个（时间戳最新）还在，指向原遗留提交；最老的两个被清理
      const mine = failed.find((b) => b.startsWith('release/v0.1.1-failed-'))
      expect(mine && env.sha(mine)).toBe(leftover)
      expect(failed).toContain('release/v0.0.9-failed-20200101000004')
      expect(failed).toContain('release/v0.0.9-failed-20200101000003')
      expect(failed).not.toContain('release/v0.0.9-failed-20200101000001')
      // 成功发布后发布临时分支本身仍按原逻辑保留
      expect(branches('release/v0.1.1')).toEqual(['release/v0.1.1'])
    },
    T
  )

  it(
    '遗留分支是 main 的祖先但没有 tag（TK-58 误判场景）：视为失败遗留，改名留档后照常发布',
    () => {
      env = createReleaseEnv({ withRemote: false })
      const mainBefore = env.sha('main')
      // 遗留分支恰好指向 main（上一次发布失败后 main 又前进、遗留分支成了 main 的祖先）
      env.git(env.repo, 'branch', 'release/v0.1.1', 'main')
      const r = env.release(['--no-push'])
      expect(r.code).toBe(0)
      expect(r.out).toContain('上次失败遗留的发布临时分支')
      expect(r.out).toContain('没有 tag v0.1.1')
      const failed = branches('release/*-failed-*')
      expect(failed).toHaveLength(1)
      expect(failed[0]).toContain('release/v0.1.1-failed-')
      expect(env.sha(failed[0])).toBe(mainBefore)
      // 照常发布：main 前进到 v0.1.1 并打了 tag
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"')
      expect(env.git(env.repo, 'tag', '-l', 'v0.1.1')).toBe('v0.1.1')
    },
    T
  )

  it(
    '同名分支对应的版本已有 tag（该版本已发布过）：版本基准跳过它发下一版，遗留分支与本次发布无关、原样保留',
    () => {
      env = createReleaseEnv({ withRemote: false })
      // v0.1.1 发布过（tag 在 main 上），当时的发布临时分支 release/v0.1.1 遗留下来
      env.git(env.repo, 'tag', 'v0.1.1', 'main')
      env.git(env.repo, 'branch', 'release/v0.1.1', 'main')
      const r = env.release(['--no-push'])
      // 发布与否只认 tag：新版本基准把 v0.1.1 算进去，发的是 0.1.2，走到 213 行 tag 检查的是 v0.1.2（防御性兜底，正常到不了）
      expect(r.code).toBe(0)
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.2"')
      expect(env.git(env.repo, 'tag', '-l', 'v0.1.2')).toBe('v0.1.2')
      // 遗留分支与本次发布同名不同版本：不改名、不报错，原样保留
      expect(branches('release/v0.1.1')).toEqual(['release/v0.1.1'])
      expect(branches('release/*-failed-*')).toEqual([])
    },
    T
  )

  it(
    '合入 develop 冲突：提示包含冲突文件、与 main 的分叉提交数和下一步；不改名场景之外 main 未动',
    () => {
      env = createReleaseEnv({ withRemote: false })
      // main 与 develop 各改 README.md 同一行 → 合入 develop 必然冲突
      env.git(env.repo, 'checkout', '-q', 'main')
      writeFileSync(join(env.repo, 'README.md'), 'from main\n')
      env.git(env.repo, 'add', 'README.md')
      env.git(env.repo, 'commit', '-q', '-m', 'main readme')
      env.git(env.repo, 'checkout', '-q', 'develop')
      env.commitFile('README.md', 'from develop')
      expect(env.git(env.repo, 'rev-list', '--count', 'develop..main')).toBe('1')
      const mainBefore = env.sha('main')
      const r = env.release(['--no-push'])
      expect(r.code).not.toBe(0)
      expect(r.out + r.err).toContain('冲突文件：')
      expect(r.out + r.err).toContain('README.md')
      expect(r.out + r.err).toContain('本地 develop 与 main 已分叉（main 有 1 个 develop 没有的提交）')
      expect(r.out + r.err).toContain('把 main 合入 develop')
      expect(env.sha('main')).toBe(mainBefore)
    },
    T
  )

  it(
    '遗留分支被 worktree 检出：报错退出，不改名、不动 main',
    () => {
      env = createReleaseEnv({ withRemote: false })
      const mainBefore = env.sha('main')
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
    '本机 C 工具链无法链接：立即失败并给出可操作的提示，不创建任何发布临时分支',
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

describe('release.sh：发布前同步远端并重算版本号（TK-346）', () => {
  /** 在 remote 上由「别人」另外发布：克隆、提交一个文件、把 package.json 版本改成 version、打 tag v<version>，推回 main 与 tag */
  const otherRelease = (e: ReleaseEnv, remote: string, version: string, file = 'theirs.txt', content = 't\n'): string => {
    const other = join(e.root, `other-${version}`)
    e.git(e.root, 'clone', '-q', remote, other)
    e.git(other, 'config', 'user.email', 'o@o')
    e.git(other, 'config', 'user.name', 'o')
    writeFileSync(join(other, file), content)
    writeFileSync(join(other, 'package.json'), `{\n  "name": "x",\n  "version": "${version}"\n}\n`)
    e.git(other, 'add', '-A')
    e.git(other, 'commit', '-q', '-m', `release ${version}`)
    e.git(other, 'tag', '-a', `v${version}`, '-m', `v${version}`)
    e.git(other, 'push', '-q', 'origin', 'main', `v${version}`)
    return e.git(other, 'rev-parse', 'HEAD')
  }

  it(
    '远端 main 领先且带更高 tag：合入它，版本 = 各远端最大版本 + 1，所有远端推送成功（快进）',
    () => {
      env = createReleaseEnv({ withRemote: true, secondRemote: true })
      // 两个远端都有本地 main（0.1.0）；github 上别处发布了 0.1.2（本地没有该 tag 也没有该提交）
      env.git(env.repo, 'push', '-q', 'origin', 'main:main')
      env.git(env.repo, 'push', '-q', 'github', 'main:main')
      const theirs = otherRelease(env, env.remote2, '0.1.2')
      const r = env.release()
      expect(r.code).toBe(0)
      expect(r.out).toContain('合入 github/main')
      expect(marker(r.out, 'FLAGSHIP_RELEASED')).toBe('0.1.3')
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.3"')
      // 远端提交与 develop 的改动都在 main 里
      expect(spawnSync('git', ['merge-base', '--is-ancestor', theirs, 'main'], { cwd: env.repo }).status).toBe(0)
      expect(env.git(env.repo, 'show', 'main:theirs.txt')).toBe('t')
      expect(env.git(env.repo, 'show', 'main:feature.txt')).toBe('feat')
      // 两个远端都快进到新 main，tag 都推送
      expect(marker(r.out, 'FLAGSHIP_PUSH')).toBe('pushed')
      expect(env.remoteSha('refs/heads/main')).toBe(env.sha('main'))
      expect(env.remote2Sha('refs/heads/main')).toBe(env.sha('main'))
      expect(env.remoteHas('refs/tags/v0.1.3')).toBe(true)
      expect(env.remote2Has('refs/tags/v0.1.3')).toBe(true)
      expect(env.sha('develop')).toBe(env.sha('main'))
    },
    T
  )

  it(
    '版本基准取各来源最大值：远端只有 tag 更高（main 的 package.json 较低）时也不撞 tag；显式版本必须大于基准',
    () => {
      env = createReleaseEnv({ withRemote: true })
      env.git(env.repo, 'push', '-q', 'origin', 'main:main')
      // 远端多一个更高的 tag（指向远端 main），package.json 仍是 0.1.0
      env.git(env.repo, 'tag', 'v0.4.0', 'main')
      env.git(env.repo, 'push', '-q', 'origin', 'refs/tags/v0.4.0')
      env.git(env.repo, 'tag', '-d', 'v0.4.0')
      const low = env.release(['0.3.0', '--dry-run'])
      expect(low.code).not.toBe(0)
      expect(low.err).toContain('必须大于当前最大版本 0.4.0')
      const r = env.release(['minor', '--dry-run'])
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_DRY_RUN')).toBe('0.5.0')
    },
    T
  )

  it(
    '本地与远端有同名但指向不同的旧 tag：不因 clobber 导致 fetch 失败，版本仍按两边最大值算',
    () => {
      env = createReleaseEnv({ withRemote: true })
      env.git(env.repo, 'push', '-q', 'origin', 'main:main')
      // 远端 v0.2.0 指向 main；本地 v0.2.0 指向 develop（同名异指）
      env.git(env.repo, 'tag', 'v0.2.0', 'main')
      env.git(env.repo, 'push', '-q', 'origin', 'refs/tags/v0.2.0')
      env.git(env.repo, 'tag', '-d', 'v0.2.0')
      env.git(env.repo, 'tag', 'v0.2.0', 'develop')
      const r = env.release(['--dry-run'])
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_DRY_RUN')).toBe('0.2.1')
      expect(env.sha('refs/tags/v0.2.0^{commit}')).toBe(env.sha('develop'))
    },
    T
  )

  it(
    '合入远端有冲突：失败退出、main / develop / tag 都不动，提示 develop 与 main 的分叉和下一步',
    () => {
      env = createReleaseEnv({ withRemote: true })
      env.git(env.repo, 'push', '-q', 'origin', 'main:main')
      // 别人在远端改了 feature.txt；develop 里 feature.txt 也不同 → develop 与远端 main 冲突
      otherRelease(env, env.remote, '0.1.2', 'feature.txt', 'their version\n')
      const mainBefore = env.sha('main')
      const developBefore = env.sha('develop')
      const r = env.release()
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('冲突')
      expect(r.err).toContain('feature.txt')
      // 有远端时分叉基准是远端 main，提示可操作的下一步（同步各 remote 到 develop）
      expect(r.err).toContain('本地 develop 与 main 已分叉')
      expect(r.err).toContain('refs/remotes/origin/main')
      expect(r.err).toContain('同步各 remote 到 develop')
      expect(env.sha('main')).toBe(mainBefore)
      expect(env.sha('develop')).toBe(developBefore)
      expect(env.git(env.repo, 'tag', '--list', 'v0.1.3')).toBe('')
      expect(env.remoteHas('refs/tags/v0.1.3')).toBe(false)
    },
    T
  )

  it(
    'fetch 失败（远端不可达）：报错退出，不跳过该远端；--no-push 则不碰远端',
    () => {
      env = createReleaseEnv({ withRemote: true })
      env.git(env.repo, 'remote', 'set-url', 'origin', join(env.root, 'no-such-remote.git'))
      const mainBefore = env.sha('main')
      const r = env.release()
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('fetch origin 失败')
      expect(env.sha('main')).toBe(mainBefore)
      expect(env.git(env.repo, 'tag', '--list', 'v0.1.1')).toBe('')
      const np = env.release(['--no-push'])
      expect(np.code).toBe(0)
      expect(marker(np.out, 'FLAGSHIP_RELEASED')).toBe('0.1.1')
    },
    T
  )

  it(
    '--dry-run：只算版本并试合并，不改 main / develop / tag / 分支',
    () => {
      env = createReleaseEnv({ withRemote: true })
      env.git(env.repo, 'push', '-q', 'origin', 'main:main')
      otherRelease(env, env.remote, '0.1.2')
      const mainBefore = env.sha('main')
      const developBefore = env.sha('develop')
      const r = env.release(['--dry-run'])
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_DRY_RUN')).toBe('0.1.3')
      // 回显要发布的提交：app 发布前据此核对（TK-692）
      expect(marker(r.out, 'FLAGSHIP_DRY_RUN_COMMIT')).toBe(developBefore)
      expect(env.sha('main')).toBe(mainBefore)
      expect(env.sha('develop')).toBe(developBefore)
      expect(env.git(env.repo, 'branch', '--list', 'release/*')).toBe('')
      expect(env.git(env.repo, 'tag', '--list', 'v0.1.3')).toBe('')
      expect(env.git(env.repo, 'status', '--porcelain')).toBe('')
    },
    T
  )
})

describe('release.sh：敏感信息检查（公开仓库防护）', () => {
  it(
    '即将发布的提交命中清单：中止发布，main / develop / 远端 / tag / 发布临时分支都不动；--dry-run 同样中止；清单不存在只警告',
    () => {
      env = createReleaseEnv({ withRemote: true })
      const list = join(env.root, 'patterns.txt')
      writeFileSync(list, '/acme-core/i\n')
      env.commitFile('leak.md', 'docs: 接入 ACME-core 的说明')
      const [main0, dev0] = [env.sha('main'), env.sha('develop')]
      const r = env.release([], { FLAGSHIP_SENSITIVE_PATTERNS: list })
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('敏感信息检查未通过')
      expect(r.err).toContain('leak.md:1')
      expect(r.err).toContain('提交信息')
      expect([env.sha('main'), env.sha('develop')]).toEqual([main0, dev0])
      expect(env.remoteHas('refs/heads/main')).toBe(false)
      expect(env.git(env.repo, 'tag', '-l')).toBe('')
      expect(env.git(env.repo, 'branch', '--list', 'release/*')).toBe('')
      const dry = env.release(['--dry-run'], { FLAGSHIP_SENSITIVE_PATTERNS: list })
      expect(dry.code).not.toBe(0)
      expect(dry.err).toContain('敏感信息检查未通过')
      // 清单不存在：只警告，照常发布
      const ok = env.release([])
      expect(ok.code).toBe(0)
      expect(ok.err).toContain('未找到敏感词清单')
    },
    T
  )

  it(
    '只扫这次会发布的提交：已在远端 main 上的历史命中清单不拦，新提交干净即可发布',
    () => {
      env = createReleaseEnv({ withRemote: true })
      expect(env.release([]).code).toBe(0) // 首次发布（feature.txt 内容为 feat）已推到远端
      env.commitFile('next.md', 'docs: next')
      const list = join(env.root, 'patterns.txt')
      writeFileSync(list, '^feat$\n')
      const r = env.release([], { FLAGSHIP_SENSITIVE_PATTERNS: list })
      expect(r.code).toBe(0)
      expect(r.out).toContain('未发现敏感内容')
      expect(marker(r.out, 'FLAGSHIP_RELEASED')).toBe('0.1.2')
    },
    T
  )
})

describe('release.sh：全量测试发现的问题没修好时拒绝发布', () => {
  it(
    '存在 flagship-release-blocked：发布与 --dry-run 都在动任何东西之前报错并列出任务号；--allow-test-failures 只警告、照常进行',
    () => {
      env = createReleaseEnv({ withRemote: false })
      writeFileSync(join(env.repo, '.git', 'flagship-release-blocked'), 'fix\tTK-7\t修复全量测试失败（a › 甲）\nfix\tTK-9\t修复全量测试失败（smoke › 主窗口）\n')
      const [main0, dev0] = [env.sha('main'), env.sha('develop')]
      const r = env.release(['--no-push'])
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('全量测试发现的问题还没修好（TK-7 TK-9）')
      expect(r.err).toContain('smoke › 主窗口')
      expect([env.sha('main'), env.sha('develop')]).toEqual([main0, dev0])
      expect(env.git(env.repo, 'branch', '--list', 'release/*')).toBe('')
      expect(env.release(['--no-push', '--dry-run']).code).not.toBe(0)
      const dry = env.release(['--no-push', '--dry-run', '--allow-test-failures'])
      expect(dry.code).toBe(0)
      expect(dry.err).toContain('--allow-test-failures 已跳过拦截')
      expect(marker(dry.out, 'FLAGSHIP_DRY_RUN')).toBe('0.1.1')
    },
    T
  )

  it(
    '旧版 app 写的 flagship-stress-pending 与旧参数名仍然有效',
    () => {
      env = createReleaseEnv({ withRemote: false })
      writeFileSync(join(env.repo, '.git', 'flagship-stress-pending'), 'fix\tTK-7\t修复\n')
      expect(env.release(['--no-push', '--dry-run']).code).not.toBe(0)
      expect(env.release(['--no-push', '--dry-run', '--allow-stress-pending']).code).toBe(0)
    },
    T
  )
})

describe('release.sh：指定发布 develop 上的提交（TK-686）', () => {
  it(
    '后合入的提交不进 main、develop 不动；下一次发布成功并带上它和版本号提交',
    () => {
      env = createReleaseEnv({ withRemote: true })
      const tested = env.sha('develop')
      env.commitFile('later.txt', 'later')
      const later = env.sha('develop')
      const r = env.release(['--commit', tested])
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_DEVELOP_SYNC')).toBe('skipped')
      expect(env.sha('develop')).toBe(later)
      expect(env.git(env.repo, 'ls-tree', '--name-only', 'main')).not.toContain('later.txt')
      expect(env.remoteSha('refs/heads/main')).toBe(env.sha('main'))
      // 没有新内容
      expect(env.release(['--commit', tested]).err).toContain('没有可发布的内容')

      const next = env.release()
      expect(next.code).toBe(0)
      expect(env.git(env.repo, 'ls-tree', '--name-only', 'main')).toContain('later.txt')
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.2"')
      expect(env.sha('develop')).toBe(env.sha('main'))
    },
    T
  )

  it(
    '不在 develop 上的提交：动任何东西之前报错',
    () => {
      env = createReleaseEnv({ withRemote: false })
      const stray = env.git(env.repo, 'commit-tree', '-p', 'develop', '-m', 'stray', 'develop^{tree}')
      const main0 = env.sha('main')
      const r = env.release(['--no-push', '--commit', stray])
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('不在 develop 上')
      expect(env.sha('main')).toBe(main0)
    },
    T
  )
})

describe('release.sh：自动发布时跳过连不上的远端、下次补推（TK-696）', () => {
  const SKIP = '--skip-unreachable'
  /** origin 换成 ssh 地址，由假 ssh 决定失败的样子；返回跑脚本用的环境与恢复函数 */
  const breakOrigin = (e: ReleaseEnv, message = 'ssh: connect to host host.invalid port 22: Operation timed out'): { env: Record<string, string>; restore: () => void } => {
    const ssh = join(e.root, 'fake-ssh.sh')
    writeFileSync(ssh, `#!/bin/sh\necho '${message}' >&2\nexit 255\n`, { mode: 0o755 })
    e.git(e.repo, 'remote', 'set-url', 'origin', 'ssh://git@host.invalid/repo.git')
    return { env: { GIT_SSH_COMMAND: ssh }, restore: () => e.git(e.repo, 'remote', 'set-url', 'origin', e.remote) }
  }
  const setup = (): ReleaseEnv => {
    const e = createReleaseEnv({ withRemote: true, secondRemote: true })
    e.git(e.repo, 'push', '-q', 'origin', 'main:main')
    e.git(e.repo, 'push', '-q', 'github', 'main:main')
    return e
  }

  it(
    '一个远端连不上：发到另一个；恢复后下一次补上漏掉的 main 和 tag，不推别的 tag',
    () => {
      env = setup()
      const down = breakOrigin(env)
      env.git(env.repo, 'tag', 'mine', 'main')
      const r = env.release([SKIP], down.env)
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_RELEASED')).toBe('0.1.1')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REMOTES')).toBe('github:pushed,origin:skipped')
      expect(marker(r.out, 'FLAGSHIP_PUSH_REASON')).toContain('origin')
      expect(env.remote2Has('refs/tags/v0.1.1')).toBe(true)
      expect(env.remoteHas('refs/tags/v0.1.1')).toBe(false)
      down.restore()
      // 没有新内容，只补推
      const c = env.release(['--catch-up', SKIP])
      expect(c.code).toBe(0)
      expect(marker(c.out, 'FLAGSHIP_PUSH_REMOTES')).toBe('origin:pushed')
      expect(env.remoteSha('refs/heads/main')).toBe(env.sha('main'))
      expect(env.remoteHas('refs/tags/v0.1.1')).toBe(true)
      expect(env.remoteHas('refs/tags/mine')).toBe(false)
      expect(marker(env.release(['--catch-up', SKIP]).out, 'FLAGSHIP_PUSH_REMOTES')).toBe('')
    },
    T
  )

  it(
    '下一次正常发布时，连同漏掉的 tag 一起推上',
    () => {
      env = setup()
      const down = breakOrigin(env)
      expect(env.release([SKIP], down.env).code).toBe(0)
      down.restore()
      env.commitFile('next.txt', 'next')
      const r = env.release()
      expect(r.code).toBe(0)
      expect(env.remoteHas('refs/tags/v0.1.1')).toBe(true)
      expect(env.remoteHas('refs/tags/v0.1.2')).toBe(true)
      expect(env.remoteSha('refs/heads/main')).toBe(env.sha('main'))
    },
    T
  )

  it(
    '补推时远端 main 已分叉：不强推，报失败；敏感词命中也不推',
    () => {
      env = setup()
      const down = breakOrigin(env)
      expect(env.release([SKIP], down.env).code).toBe(0)
      down.restore()
      const patterns = join(env.root, 'patterns.txt')
      writeFileSync(patterns, 'feat\n')
      expect(env.release(['--catch-up', SKIP], { FLAGSHIP_SENSITIVE_PATTERNS: patterns }).code).not.toBe(0)
      expect(env.remoteHas('refs/tags/v0.1.1')).toBe(false)
      // 别处往 origin 推了一个提交
      const theirs = env.git(env.remote, 'commit-tree', '-p', 'main', '-m', 'theirs', 'main^{tree}')
      env.git(env.remote, 'update-ref', 'refs/heads/main', theirs)
      const c = env.release(['--catch-up', SKIP])
      expect(c.code).toBe(3)
      expect(marker(c.out, 'FLAGSHIP_PUSH_REMOTES')).toBe('origin:failed')
      expect(marker(c.out, 'FLAGSHIP_PUSH_REASON')).toContain('不会强推')
      expect(env.remoteSha('refs/heads/main')).toBe(theirs)
    },
    T
  )

  it(
    '全部连不上、认证失败、没带参数（手动发布）：照旧中止，main 不动',
    () => {
      env = setup()
      const mainBefore = env.sha('main')
      const auth = breakOrigin(env, 'git@host.invalid: Permission denied (publickey).')
      const denied = env.release([SKIP], auth.env)
      expect(denied.code).not.toBe(0)
      expect(denied.err).toContain('fetch origin 失败')
      const down = breakOrigin(env)
      const manual = env.release([], down.env)
      expect(manual.code).not.toBe(0)
      expect(manual.err).toContain('不会跳过远端')
      env.git(env.repo, 'remote', 'set-url', 'github', 'ssh://git@host.invalid/two.git')
      const all = env.release([SKIP], down.env)
      expect(all.code).not.toBe(0)
      expect(all.err).toContain('所有远端都连不上')
      expect(env.sha('main')).toBe(mainBefore)
    },
    T
  )

  it(
    '连接超时按连不上处理',
    () => {
      env = setup()
      const down = breakOrigin(env)
      writeFileSync(down.env['GIT_SSH_COMMAND']!, '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 })
      const r = env.release([SKIP, '--dry-run'], { ...down.env, FLAGSHIP_RELEASE_NET_TIMEOUT: '1' })
      expect(r.code).toBe(0)
      expect(r.out).toContain('跳过 origin')
    },
    T
  )
})
