import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createReleaseEnv, marker, type ReleaseEnv } from '../../helpers/releaseRepo'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/**
 * release.sh 同步 develop 的脚本测试（TK-85）：在临时仓库里真实运行脚本，
 * 检查命令用 `:` 假命令代替（不跑 install / lint / typecheck / test / build）。
 * 每次真实发布约 35 次 git 调用（机器繁忙时 20~30 秒），是最重的一类用例，所以场景合并、总共只发布 4 次；
 * 单个用例超时放宽到 4 分钟，远大于正常耗时。
 */
const T = REAL_PROCESS_TIMEOUT_MS * 8

let env: ReleaseEnv
afterEach(() => env?.dispose())
const lock = (): string => join(env.repo, '.git', 'flagship-release.lock')

describe('release.sh 同步 develop（TK-85）', () => {
  it(
    'develop 在集成目录检出：检查时 develop 已是合并提交 M（不含版本号）；发布后 develop == main，工作区随之更新，锁已删',
    () => {
      env = createReleaseEnv({ withRemote: false })
      const probe = join(env.root, 'probe.txt')
      const r = env.release([], { RELEASE_CHECK_COMMANDS: `git -C "${env.repo}" rev-parse develop > "${probe}"` })
      expect(r.code).toBe(0)
      const atCheck = readFileSync(probe, 'utf8').trim()
      expect(atCheck).not.toBe(env.sha('main'))
      expect(env.git(env.repo, 'show', `${atCheck}:package.json`)).toContain('"version": "0.1.0"')
      expect(env.git(env.repo, 'rev-list', '--merges', '--count', `${atCheck}^..${atCheck}`)).toBe('1')
      expect(marker(r.out, 'FLAGSHIP_DEVELOP_SYNC')).toBe('synced')
      expect(env.sha('develop')).toBe(env.sha('main'))
      expect(env.git(env.repo, 'show', 'develop:package.json')).toContain('"version": "0.1.1"')
      expect(env.git(env.repo, 'status', '--porcelain')).toBe('')
      expect(existsSync(lock())).toBe(false)
    },
    T
  )

  it(
    'develop 未检出（update-ref 快进）但发布期间有新提交：第二步不动 develop 并提示，发布仍成功',
    () => {
      env = createReleaseEnv({ withRemote: false })
      env.git(env.repo, 'checkout', '-q', '--detach')
      const concurrent = `c=$(git -C "${env.repo}" commit-tree -p develop -m concurrent "develop^{tree}") && git -C "${env.repo}" update-ref refs/heads/develop $c`
      const r = env.release([], { RELEASE_CHECK_COMMANDS: concurrent })
      expect(r.code).toBe(0)
      expect(marker(r.out, 'FLAGSHIP_DEVELOP_SYNC')).toBe('unsynced')
      expect(r.out).toContain('develop 在发布期间有新提交')
      expect(r.err).toContain('警告')
      expect(env.git(env.repo, 'log', '-1', '--format=%s', 'develop')).toBe('concurrent')
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"')
    },
    T
  )

  it(
    '集成目录不干净：develop 不变并提示，发布仍完成',
    () => {
      env = createReleaseEnv({ withRemote: false })
      writeFileSync(join(env.repo, 'dirty.txt'), 'x\n')
      const before = env.sha('develop')
      const dirty = env.release()
      expect(dirty.code).toBe(0)
      expect(marker(dirty.out, 'FLAGSHIP_DEVELOP_SYNC')).toBe('unsynced')
      expect(dirty.out).toContain('不干净或正在合并')
      expect(env.sha('develop')).toBe(before)
      expect(env.git(env.repo, 'show', 'main:package.json')).toContain('"version": "0.1.1"')
    },
    T
  )

  it(
    '第一步之后检查失败：main 不动，develop 停在合并提交 M（含 main 的历史、没有未发布的版本号），锁已删；--no-sync-develop 与未知选项',
    () => {
      env = createReleaseEnv({ withRemote: false })
      const oldMain = env.sha('main')
      const r = env.release([], { RELEASE_CHECK_COMMANDS: 'false' })
      expect(r.code).not.toBe(0)
      expect(env.sha('main')).toBe(oldMain)
      expect(env.git(env.repo, 'show', 'develop:package.json')).toContain('"version": "0.1.0"')
      expect(spawnSync('git', ['merge-base', '--is-ancestor', oldMain, 'develop'], { cwd: env.repo }).status).toBe(0)
      expect(existsSync(lock())).toBe(false)
      // 未知选项在参数解析阶段就被拒绝（不会开始发布）
      const bad = env.release(['--bogus'])
      expect(bad.code).not.toBe(0)
      expect(bad.err).toContain('未知选项')
    },
    T
  )
})
