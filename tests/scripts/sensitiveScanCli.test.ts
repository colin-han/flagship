import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../helpers/timeouts'

/** scripts/sensitive-scan.mjs 命令行：在临时仓库里真实运行（pre-commit 的 --staged 与 release.sh 的 --commits）。 */
const SCAN = resolve(__dirname, '../../scripts/sensitive-scan.mjs')
const T = REAL_PROCESS_TIMEOUT_MS

let root: string
let repo: string
let list: string
const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const commit = (file: string, content: string, msg: string): string => {
  writeFileSync(join(repo, file), content)
  git('add', file)
  git('commit', '-q', '-m', msg)
  return git('rev-parse', 'HEAD')
}
/** patterns 为 null 时指向不存在的清单 */
const scan = (args: string[], patterns: string | null = list) =>
  spawnSync(process.execPath, [SCAN, '--repo', repo, ...args], {
    encoding: 'utf8',
    env: { ...process.env, FLAGSHIP_SENSITIVE_PATTERNS: patterns ?? join(root, 'missing.txt') }
  })

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fl-scan-')))
  repo = join(root, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  list = join(root, 'patterns.txt')
  writeFileSync(list, '# 测试清单\nacme-core\n/\\bACME\\b/i\n')
  commit('a.txt', 'hello\n', 'init')
})
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

describe('sensitive-scan.mjs', () => {
  it(
    '--staged：暂存内容命中则退出码 1 并报出位置；干净则 0；未暂存的改动不扫',
    () => {
      writeFileSync(join(repo, 'b.md'), '正常\n提到 Acme 公司\n')
      git('add', 'b.md')
      const hit = scan(['--staged'])
      expect(hit.status).toBe(1)
      expect(hit.stderr).toContain('b.md:2')
      git('reset', '-q')
      writeFileSync(join(repo, 'c.md'), 'acme-core\n') // 未暂存
      expect(scan(['--staged']).status).toBe(0)
    },
    T
  )

  it(
    '--commits … --not …：只扫范围内提交的信息与新增内容，范围外的历史不算',
    () => {
      const base = commit('old.md', 'acme-core 旧内容\n', 'old')
      const tip = commit('n.md', '干净\n', 'docs: 干净')
      expect(scan(['--commits', tip, '--not', base]).status).toBe(0)
      const bad = commit('m.md', '干净\n', 'feat: 接入 ACME 的接口')
      const r = scan(['--commits', bad, '--not', base])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`${bad.slice(0, 7)} 提交信息`)
      expect(r.stderr).not.toContain('old.md')
    },
    T
  )

  it(
    '清单不存在：警告并放行；清单有非法正则：退出码 2；参数不对：退出码 2',
    () => {
      writeFileSync(join(repo, 'b.md'), 'acme-core\n')
      git('add', 'b.md')
      const missing = scan(['--staged'], null)
      expect(missing.status).toBe(0)
      expect(missing.stderr).toContain('未找到敏感词清单')
      writeFileSync(list, '(bad\n')
      expect(scan(['--staged']).status).toBe(2)
      expect(scan([]).status).toBe(2)
    },
    T
  )
})
