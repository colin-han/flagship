import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** release.sh 脚本测试的临时环境：main（v0.1.0）与领先一个提交的 develop（仓库根检出 develop），origin 指向本地 bare 仓库。 */
export interface ReleaseEnv {
  root: string
  repo: string
  remote: string
  /** 第二个 bare 远端（名为 github，仅 secondRemote 时存在） */
  remote2: string
  git: (cwd: string, ...args: string[]) => string
  sha: (ref: string) => string
  /** bare 远端上的 ref 是否存在 / 指向哪个提交 */
  remoteHas: (ref: string) => boolean
  remoteSha: (ref: string) => string
  remote2Has: (ref: string) => boolean
  remote2Sha: (ref: string) => string
  /** 在 repo 里提交一个新文件（develop 上） */
  commitFile: (name: string, message: string) => void
  release: (args?: string[], env?: Record<string, string>) => { code: number; out: string; err: string }
  dispose: () => void
}

const SCRIPT = resolve(__dirname, '../../scripts/release.sh')
/** release.sh 调用的敏感信息扫描脚本，一并拷进临时仓库 */
const SCAN_SCRIPTS = ['sensitive-scan.mjs', 'sensitive-scan-lib.mjs']

export function createReleaseEnv(opts: { withRemote: boolean; secondRemote?: boolean }): ReleaseEnv {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fl-rel-')))
  const repo = join(root, 'repo')
  const remote = join(root, 'remote.git')
  const remote2 = join(root, 'remote2.git')
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 't@t')
  git(repo, 'config', 'user.name', 't')
  copyFileSync(SCRIPT, join(repo, 'scripts', 'release.sh'))
  for (const f of SCAN_SCRIPTS) copyFileSync(resolve(__dirname, '../../scripts', f), join(repo, 'scripts', f))
  writeFileSync(join(repo, 'package.json'), '{\n  "name": "x",\n  "version": "0.1.0"\n}\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'init')
  if (opts.withRemote) {
    git(root, 'init', '-q', '--bare', '-b', 'main', remote)
    git(repo, 'remote', 'add', 'origin', remote)
    if (opts.secondRemote) {
      git(root, 'init', '-q', '--bare', '-b', 'main', remote2)
      git(repo, 'remote', 'add', 'github', remote2)
    }
  }
  git(repo, 'checkout', '-q', '-b', 'develop')
  const commitFile = (name: string, message: string): void => {
    writeFileSync(join(repo, name), `${message}\n`)
    git(repo, 'add', name)
    git(repo, 'commit', '-q', '-m', message)
  }
  commitFile('feature.txt', 'feat')
  return {
    root,
    repo,
    remote,
    remote2,
    git,
    sha: (ref) => git(repo, 'rev-parse', ref),
    remoteHas: (ref) => spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: remote }).status === 0,
    remoteSha: (ref) => git(remote, 'rev-parse', '--verify', '--quiet', ref),
    remote2Has: (ref) => spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: remote2 }).status === 0,
    remote2Sha: (ref) => git(remote2, 'rev-parse', '--verify', '--quiet', ref),
    commitFile,
    release: (args = [], env = {}) => {
      const r = spawnSync('bash', ['scripts/release.sh', ...args], { cwd: repo, encoding: 'utf8', env: {
          ...process.env,
          RELEASE_CHECK_COMMANDS: ':',
          FLAGSHIP_RELEASE_SKIP_TOOLCHAIN_CHECK: '1',
          // 默认指向不存在的清单：不读本机真实的敏感词清单，用例需要时自己传
          FLAGSHIP_SENSITIVE_PATTERNS: join(root, 'no-sensitive-patterns.txt'),
          ...env
        } })
      return { code: r.status ?? -1, out: r.stdout, err: r.stderr }
    },
    dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

/** 取脚本输出里的 KEY=value 标记行 */
export const marker = (out: string, key: string): string => new RegExp(`^${key}=(.*)$`, 'm').exec(out)?.[1] ?? ''
