// 敏感信息扫描（公开仓库防护）：命中本机清单里的词就以退出码 1 拦下。
// 清单：环境变量 FLAGSHIP_SENSITIVE_PATTERNS 指定的文件，默认 ${XDG_CONFIG_HOME:-~/.config}/flagship/sensitive-patterns.txt；
// 清单只在本机，绝不进仓库。清单不存在时只警告、放行（退出码 0），方便他人克隆后正常开发。
//
// 用法：
//   node scripts/sensitive-scan.mjs --staged                         # pre-commit：扫描暂存区新增内容
//   node scripts/sensitive-scan.mjs --commits <rev>... [--not <rev>...]  # release.sh：扫描即将推送的提交（信息 + 新增内容）
//   可加 --repo <目录> 指定仓库（默认当前目录）。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { BODY_END, COMMIT_MARK, formatFindings, parsePatterns, scanDiff, scanLog } from './sensitive-scan-lib.mjs'

const TAG = '[sensitive-scan]'
const args = process.argv.slice(2)
let repo = process.cwd()
let mode = ''
/** @type {string[]} */
const revs = []
/** @type {string[]} */
const nots = []
for (let i = 0, into = revs; i < args.length; i++) {
  const a = args[i]
  if (a === '--repo') repo = args[++i] ?? repo
  else if (a === '--staged') mode = 'staged'
  else if (a === '--commits') { mode = 'commits'; into = revs }
  else if (a === '--not') into = nots
  else if (a.startsWith('-')) { process.stderr.write(`${TAG} 未知参数 ${a}\n`); process.exit(2) }
  else into.push(a)
}
if (mode === '' || (mode === 'commits' && revs.length === 0)) {
  process.stderr.write(`${TAG} 用法：--staged | --commits <rev>... [--not <rev>...]\n`)
  process.exit(2)
}

const file =
  process.env.FLAGSHIP_SENSITIVE_PATTERNS ||
  join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'flagship', 'sensitive-patterns.txt')
if (!existsSync(file)) {
  process.stderr.write(`${TAG} 警告：未找到敏感词清单 ${file}，跳过扫描（仓库是公开的，建议配置清单）\n`)
  process.exit(0)
}
const { patterns, errors } = parsePatterns(readFileSync(file, 'utf8'))
if (errors.length > 0) {
  process.stderr.write(`${TAG} 敏感词清单 ${file} 有错误：\n  ${errors.join('\n  ')}\n`)
  process.exit(2)
}
if (patterns.length === 0) process.exit(0)

const git = (gitArgs) => execFileSync('git', ['-C', repo, ...gitArgs], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 })
const diffOpts = ['--no-color', '--no-ext-diff', '-U0']
const findings =
  mode === 'staged'
    ? scanDiff(git(['diff', '--cached', ...diffOpts]), patterns)
    : scanLog(git(['log', '-p', ...diffOpts, `--format=${COMMIT_MARK}%H%n%B${BODY_END}`, ...revs, ...(nots.length > 0 ? ['--not', ...nots] : [])]), patterns)

if (findings.length > 0) {
  process.stderr.write(`${TAG} 发现 ${findings.length} 处命中敏感词清单（${file}）：\n${formatFindings(findings)}\n`)
  process.stderr.write(`${TAG} 仓库是公开的：请改用中性写法后再提交 / 发布，不要绕过检查。\n`)
  process.exit(1)
}
process.stdout.write(`${TAG} 未发现敏感内容（清单 ${patterns.length} 条）\n`)
