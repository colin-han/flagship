import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

/** 真实运行 scripts/worktree-setup.sh 一次（TK-652）：真的 git 与 clonefile(2)，yarn 是假的。非 macOS 跳过。 */
const SCRIPT = resolve(__dirname, '../../scripts/worktree-setup.sh')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'wts-real-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe.skipIf(process.platform !== 'darwin')('worktree-setup.sh', () => {
  it('从检出主工作分支的目录（不是仓库目录）克隆 node_modules', () => {
    const repo = join(root, 'repo')
    const integration = join(root, 'integration')
    const worktree = join(root, 'worker')
    const git = (cwd: string, ...args: string[]): void => void execFileSync('git', args, { cwd, stdio: 'ignore' })
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n')
    git(repo, 'add', '.gitignore')
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init')
    git(repo, 'worktree', 'add', '-q', '-b', 'develop', integration)
    git(repo, 'worktree', 'add', '-q', '-b', 'task/x', worktree)
    // 假 yarn：只记下在哪个目录被调用；主工作目录里「装」出依赖
    const yarn = join(root, 'yarn')
    writeFileSync(yarn, `#!/bin/sh\n[ -z "\${YARN_CMD+set}" ] || exit 3\necho "$(pwd -P) $*" >> "${root}/yarn.log"\nif [ "$(pwd -P)" = "${integration}" ]; then mkdir -p node_modules/pkg node_modules/.vite && echo ok > node_modules/pkg/file; fi\n`)
    chmodSync(yarn, 0o755)

    const out = execFileSync('bash', [SCRIPT], { cwd: worktree, encoding: 'utf8', env: { ...process.env, YARN_CMD: yarn, FLAGSHIP_MAIN_BRANCH: 'develop', FLAGSHIP_INTEGRATION: '' } })

    expect(out).toContain('完成：node_modules 来自克隆')
    expect(readFileSync(join(worktree, 'node_modules', 'pkg', 'file'), 'utf8')).toBe('ok\n')
    expect(existsSync(join(worktree, 'node_modules', '.vite'))).toBe(false)
    expect(readFileSync(join(root, 'yarn.log'), 'utf8').trim().split('\n')).toEqual([`${integration} install --immutable`, `${worktree} install --immutable`])
  })
})
