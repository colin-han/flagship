import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/**
 * install-local.sh / hot-update.sh 的检查开关（TK-228）：用假 volta（记录 yarn 子命令）在临时仓库里真实运行。
 * 自动更新对已验证提交不设 FLAGSHIP_INSTALL_RUN_CHECKS，脚本就只做 install 与 dist:release。
 */
let root: string
afterEach(() => root && rmSync(root, { recursive: true, force: true }))

function setup(): { repo: string; bin: string; log: string } {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fl-inst-')))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const log = join(root, 'yarn.log')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(bin)
  for (const f of ['install-local.sh', 'hot-update.sh']) copyFileSync(resolve(__dirname, '../../../scripts', f), join(repo, 'scripts', f))
  const git = (...a: string[]): void => void execFileSync('git', a, { cwd: repo })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  writeFileSync(join(repo, 'a.txt'), 'a')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  // 假 volta：volta run yarn <args> → 记录；dist:release 造出 dist/Flagship.app，build 造出 out/renderer/index.html。
  // volta run node …（TK-71）：临时仓库没有 package.json pin、本机也没有默认 runtime，模拟真实 volta 的失败——
  // 退出非 0（install-local.sh 的 seed_electron_checksums 靠 `|| return 0` 兜住），且不往 yarn 日志里写。
  writeFileSync(
    join(bin, 'volta'),
    `#!/bin/sh\nif [ "$2" = "node" ]; then echo "volta: Node is not available (stub)" >&2; exit 126; fi\necho "$3 $4" >> "${log}"\ncase "$3" in\n dist:release) mkdir -p dist/Flagship.app/Contents ;;\n build) mkdir -p out/renderer && echo x > out/renderer/index.html ;;\nesac\n`
  )
  chmodSync(join(bin, 'volta'), 0o755)
  return { repo, bin, log }
}

const yarnCalls = (log: string): string[] => readFileSync(log, 'utf8').trim().split('\n').map((l) => l.trim())

function runInstall(env: Record<string, string>): { code: number | null; out: string; calls: string[] } {
  const { repo, bin, log } = setup()
  const r = spawnSync('bash', ['scripts/install-local.sh', 'main'], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, INSTALL_DIR: join(root, 'apps'), FLAGSHIP_INSTALL_SKIP_QUIT: '1', FLAGSHIP_LSREGISTER: join(root, 'no-lsregister'), ...env }
  })
  return { code: r.status, out: r.stdout + r.stderr, calls: yarnCalls(log) }
}

describe('install-local.sh 检查开关', () => {
  it(
    '设置 FLAGSHIP_INSTALL_RUN_CHECKS：照旧跑 lint / typecheck / test，并打印各阶段耗时',
    () => {
      const r = runInstall({ FLAGSHIP_INSTALL_RUN_CHECKS: '1' })
      expect(r.out).toContain('耗时：构建与签名')
      expect(r.code).toBe(0)
      expect(r.calls).toEqual(['install --immutable', 'lint', 'typecheck', 'test', 'dist:release'])
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '未设置（已由发布脚本验证）：只 install 与 dist:release，日志写明跳过',
    () => {
      const r = runInstall({})
      expect(r.out).toContain('已由发布脚本验证，跳过重复检查')
      expect(r.code).toBe(0)
      expect(r.calls).toEqual(['install --immutable', 'dist:release'])
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})

describe('install-local.sh 刷新图标缓存（TK-270）', () => {
  it(
    'lsregister 可用：安装后对安装目录执行 -f，并打印“已刷新图标注册”',
    () => {
      const stub = join(tmpdir(), `fl-lsreg-${process.pid}`)
      const rec = `${stub}.log`
      writeFileSync(stub, `#!/bin/sh\necho "$@" > "${rec}"\n`)
      chmodSync(stub, 0o755)
      try {
        const r = runInstall({ FLAGSHIP_LSREGISTER: stub })
        expect(r.code).toBe(0)
        expect(r.out).toContain('已刷新图标注册')
        expect(readFileSync(rec, 'utf8').trim()).toBe(`-f ${join(root, 'apps', 'Flagship.app')}`)
      } finally {
        rmSync(stub, { force: true })
        rmSync(rec, { force: true })
      }
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    'lsregister 不存在或执行失败：安装照常完成，日志写明跳过',
    () => {
      const missing = runInstall({})
      expect(missing.code).toBe(0)
      expect(missing.out).toContain('跳过图标注册')
      const stub = join(tmpdir(), `fl-lsreg-fail-${process.pid}`)
      writeFileSync(stub, '#!/bin/sh\nexit 1\n')
      chmodSync(stub, 0o755)
      try {
        const failed = runInstall({ FLAGSHIP_LSREGISTER: stub })
        expect(failed.code).toBe(0)
        expect(failed.out).toContain('跳过图标注册')
      } finally {
        rmSync(stub, { force: true })
      }
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})

describe('hot-update.sh 检查开关', () => {
  const hot = (env: Record<string, string>): { code: number | null; out: string; calls: string[] } => {
    const { repo, bin, log } = setup()
    const r = spawnSync('bash', ['scripts/hot-update.sh', 'main', join(root, 'out-dir')], { cwd: repo, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, ...env } })
    return { code: r.status, out: r.stdout + r.stderr, calls: yarnCalls(log) }
  }
  it(
    '默认跑检查；FLAGSHIP_HOT_SKIP_CHECKS 跳过',
    () => {
      const a = hot({})
      expect(a.calls).toEqual(['install --immutable', 'lint', 'typecheck', 'test', 'build'])
      rmSync(root, { recursive: true, force: true })
      const b = hot({ FLAGSHIP_HOT_SKIP_CHECKS: '1' })
      expect(b.calls).toEqual(['install --immutable', 'build'])
      expect(b.out).toContain('已由发布脚本验证')
    },
    REAL_PROCESS_TIMEOUT_MS * 2
  )
})
