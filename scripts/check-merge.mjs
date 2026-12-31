// 合并检查（TK-572，`yarn check:merge`）：lint 与两项类型检查同时跑 → 全部普通测试 → 与改动有关的耗时测试。
// 任何一项失败就停下，以退出码 1 结束，最后写明是哪一项。选择规则见 check-merge-lib.mjs。
//
//   yarn check:merge            在任务分支上、或试合并但还没提交时运行
//   yarn check:merge --list     只列出会跑和跳过的耗时测试
//   yarn check:merge --names    只输出与改动有关的测试文件（普通和耗时），每行一个；给合并前验证作参考
//   yarn check:merge --related  不跑全部普通测试，只跑与改动有关的，外加读源码目录的守护测试（worker 提交前自测）
// 主工作分支默认 develop，用环境变量 FLAGSHIP_CHECK_BASE 改。
import { spawn } from 'node:child_process'
import process from 'node:process'
import { checkDependencies, depsRootFor } from './deps-check-lib.mjs'
import { changedFiles, openSelector, relatedUnitTests, repoRoot, resolveBase, SCAN_GUARD_TESTS, SLOW_PROJECT } from './check-merge-lib.mjs'
import { gitInfo, writeRecord } from './test-timings-lib.mjs'

const print = (text) => void process.stdout.write(`${text}\n`)
const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)} 秒`
const root = repoRoot()

/** 运行一条 yarn 命令。quiet = 先攒着输出，结束后一起给出（同时跑的几项不会混在一起）。 */
const yarn = (args, { quiet = false } = {}) =>
  new Promise((done) => {
    const p = spawn('yarn', args, { cwd: root, stdio: ['ignore', quiet ? 'pipe' : 'inherit', quiet ? 'pipe' : 'inherit'] })
    let output = ''
    for (const s of [p.stdout, p.stderr]) s?.setEncoding('utf8').on('data', (d) => void (output += d))
    p.once('error', (e) => done({ ok: false, output: String(e) }))
    p.once('close', (code, signal) => done({ ok: code === 0, output: code === 0 || code !== null ? output : `${output}\n被信号 ${signal} 结束` }))
  })

/** 整次检查的用时记录（本机看板 TK-631）；中途被停掉时不记。 */
const record = (failedStep) =>
  writeRecord(
    { v: 1, at: new Date(started).toISOString(), kind: 'check:merge', part: 'total', ...source, durationMs: Date.now() - started, complete: true, ok: !failedStep, ...(failedStep ? { failedStep } : {}) },
    { cwd: root }
  )

const fail = (names) => {
  record(names.join('、'))
  print(`\n[check:merge] 失败：${names.join('、')}`)
  process.exit(1)
}

const flags = process.argv.slice(2)
const unknown = flags.filter((f) => f !== '--list' && f !== '--names' && f !== '--related')
if (unknown.length > 0) {
  print(`不认识的参数：${unknown.join(' ')}`)
  process.exit(2)
}

const base = resolveBase(root)
const change = changedFiles(root, base)

const select = async () => {
  // 依赖图读不出来（如改动里有语法错误）时全跑，让测试自己报错
  const selector = await openSelector(root)
  try {
    return await selector.select(change?.files).catch((e) => ({ run: selector.all, skip: [], reason: `判断不了导入关系（${e instanceof Error ? e.message : String(e)}）` }))
  } finally {
    await selector.close()
  }
}
const describe = ({ run, skip, reason }) => {
  print(`\n[check:merge] 改动：${change ? `${change.files.length} 个文件（与 ${base} 相比，起点 ${change.from.slice(0, 8)}）` : '取不到'}`)
  print(`[check:merge] 耗时测试：跑 ${run.length} 个文件，跳过 ${skip.length} 个${reason ? `。全部运行，因为${reason}` : ''}`)
  for (const f of run) print(`  跑    ${f}`)
  for (const f of skip) print(`  跳过  ${f}`)
}

if (flags.includes('--names')) {
  const slow = await select()
  for (const f of [...new Set([...slow.run, ...(await relatedUnitTests(root, change?.files ?? []))])].sort()) print(f)
  process.exit(0)
}

if (flags.includes('--list')) {
  describe(await select())
  process.exit(0)
}

const started = Date.now()
const source = gitInfo(root)
// 里面的各次 vitest 运行按这个标记记录用时
process.env.FLAGSHIP_TIMINGS_KIND = 'check:merge'
const STATIC = [
  ['lint', ['lint']],
  ['类型检查（主进程与测试）', ['tsc', '--noEmit', '-p', 'tsconfig.node.json']],
  ['类型检查（界面）', ['tsc', '--noEmit', '-p', 'tsconfig.web.json']]
]
// 依赖核对（TK-720）：已安装的依赖与当前 yarn.lock / package.json / .yarnrc.yml / patches/ 不一致就先安装；安装失败就停下
// 核对的目录只有测试模式（FLAGSHIP_TEST_MODE=1）能用 FLAGSHIP_DEPS_ROOT 改，生产永远是本脚本所在的仓库（TK-722）
const deps = await checkDependencies(depsRootFor(root), { install: () => yarn(['install', '--immutable'], { quiet: true }), warn: print })
if (!deps.ok) {
  print(`\n===== 依赖安装（${deps.reason}）=====\n${deps.output.trim()}`)
  fail(['依赖安装'])
}
print(deps.installed ? `[check:merge] 依赖：${deps.reason}，已重新安装` : '[check:merge] 依赖与当前 yarn.lock 一致，不安装')
print('[check:merge] lint 与类型检查')
const results = await Promise.all(
  STATIC.map(async ([name, args]) => {
    const t = Date.now()
    const r = await yarn(args, { quiet: true })
    print(`  ${r.ok ? '通过' : '失败'}  ${name}（${seconds(t)}）`)
    return { name, ...r }
  })
)
const bad = results.filter((r) => !r.ok)
if (bad.length > 0) {
  for (const r of bad) print(`\n===== ${r.name} =====\n${r.output.trim()}`)
  fail(bad.map((r) => r.name))
}

const selection = await select()
describe(selection)

const test = async (name, args) => {
  const t = Date.now()
  print(`\n[check:merge] ${name}`)
  if (!(await yarn(['vitest', 'run', ...args])).ok) fail([name])
  print(`[check:merge] ${name}：通过（${seconds(t)}）`)
}
// 普通测试没有导入关系的情况更多（读源码的守护测试等），合并时总是全跑；--related 只是 worker 的快速自测，
// 但读源码目录的守护测试（SCAN_GUARD_TESTS）与改动没有导入关系，--related 时也总是跑（TK-615）
const related = flags.includes('--related') && !selection.reason ? change.files.filter((f) => /^(src|tests|packages|resources|scripts)\//.test(f)) : undefined
if (!related) await test('普通测试', ['--project', 'unit'])
else {
  if (related.length > 0) await test('普通测试（只跑有关的）', ['--project', 'unit', '--changed', change.from, '--passWithNoTests'])
  await test('普通测试（读源码的守护测试，--related 总是跑）', ['--project', 'unit', ...SCAN_GUARD_TESTS, '--passWithNoTests'])
}
if (selection.run.length > 0) await test('耗时测试', ['--project', SLOW_PROJECT, ...selection.run])

record()
print(`\n[check:merge] 全部通过（${seconds(started)}）`)
