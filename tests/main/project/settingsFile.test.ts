import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { rmSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ARTIFACT_LOCK, RELEASE_LOCK, realArtifactGitDeps } from '../../../src/main/artifacts/artifactGit'
import { readFromRepo, saveToRepo, settingsFilePathOf } from '../../../src/main/project/settingsFile'
import { makeRepo } from '../git/artifactRepo'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/**
 * 项目设置文件读写与提交（D-6 / TK-21）：真实 git 临时仓库。
 * 集成目录 = 临时仓库（检出 develop，即主工作分支）。
 */
const deps = realArtifactGitDeps()
let root: string | undefined
let repo = ''
let git: (...args: string[]) => string = () => ''
afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    root = undefined
  }
})

const setup = async (): Promise<void> => {
  const r = await makeRepo()
  root = r.root
  repo = r.repo
  git = r.git
}

const gitDir = (): string => git('rev-parse', '--absolute-git-dir').trim()

describe('项目设置文件：读（readFromRepo）', () => {
  it(
    '主工作分支检出时直接读工作区文件；文件不存在返回 undefined',
    async () => {
      await setup()
      expect(await readFromRepo(repo, 'develop', deps)).toBeUndefined()
      const rel = settingsFilePathOf('develop')
      await mkdir(dirname(join(repo, rel)), { recursive: true })
      await writeFile(join(repo, rel), '{"version":1}\n', 'utf8')
      expect(await readFromRepo(repo, 'develop', deps)).toBe('{"version":1}\n')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '主工作分支未检出（工作区没有该文件）时用 git show 读；分支里也没有返回 undefined',
    async () => {
      await setup()
      const rel = settingsFilePathOf('develop')
      await mkdir(dirname(join(repo, rel)), { recursive: true })
      await writeFile(join(repo, rel), '{"from":"develop"}\n', 'utf8')
      git('add', rel)
      git('commit', '-q', '-m', 'settings')
      git('switch', '-q', '-c', 'other', 'HEAD~1') // 切到没有这个文件的提交（集成目录不在主工作分支检出）
      expect(await readFile(join(repo, rel), 'utf8').catch(() => 'missing')).toBe('missing')
      expect(await readFromRepo(repo, 'develop', deps)).toBe('{"from":"develop"}\n')
      // 别的分支上没有这个文件
      expect(await readFromRepo(repo, 'no-such-branch', deps)).toBeUndefined()
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})

describe('项目设置文件：写并提交（saveToRepo）', () => {
  it(
    '写入并只提交这一个路径；提交信息带主工作分支名',
    async () => {
      await setup()
      const r = await saveToRepo(repo, 'develop', '{"version":1}\n', deps)
      expect(r.commit).toBeTruthy()
      const log = git('log', '-1', '--stat', '--format=%s').trim()
      expect(log.split('\n')[0]).toBe('chore(flagship): 更新项目设置（develop）')
      expect(log).toContain('.flagship/settings-develop.json')
      expect(log).not.toContain('README.md')
      expect(git('status', '--porcelain')).toBe('')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '内容与仓库里现有文件完全一致时不产生新提交',
    async () => {
      await setup()
      await saveToRepo(repo, 'develop', '{"version":1}\n', deps)
      const before = git('rev-parse', 'HEAD')
      const r = await saveToRepo(repo, 'develop', '{"version":1}\n', deps)
      expect(r.commit).toBeUndefined()
      expect(git('rev-parse', 'HEAD')).toBe(before)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '集成目录不能提交（发布锁存在）时报错且不落盘；遗留的 artifact 锁超时后被清除、照常保存',
    async () => {
      await setup()
      await writeFile(join(gitDir(), RELEASE_LOCK), 'release\n', 'utf8')
      await expect(saveToRepo(repo, 'develop', '{"version":1}\n', deps, 0)).rejects.toThrow(/发布/)
      expect(await readFile(join(repo, '.flagship', 'settings-develop.json'), 'utf8').catch(() => 'missing')).toBe('missing')
      // 发布锁移除后重试；遗留 artifact 锁（30 分钟前的 mtime）会被自动清除后继续
      await unlink(join(gitDir(), RELEASE_LOCK))
      const lock = join(gitDir(), ARTIFACT_LOCK)
      await writeFile(lock, '999999 stale\n', 'utf8')
      utimesSync(lock, new Date(Date.now() - 31 * 60_000), new Date(Date.now() - 31 * 60_000))
      const r = await saveToRepo(repo, 'develop', '{"version":1}\n', deps)
      expect(r.commit).toBeTruthy()
      expect(git('log', '-1', '--stat', '--format=').trim()).toContain('settings-develop.json')
    },
    REAL_PROCESS_TIMEOUT_MS * 4
  )
})
