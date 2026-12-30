// 查询测试用时记录（本机看板 TK-631）：
//   volta run node scripts/test-timings.mjs [--days 7] [--top 20]
import process from 'node:process'
import { readRecords, summarize, timingsDir } from './test-timings-lib.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const at = args.indexOf(name)
  return at < 0 ? fallback : Number(args[at + 1])
}
const days = option('--days', 7)
const top = option('--top', 20)
const known = args.every((a, i) => a === '--days' || a === '--top' || args[i - 1] === '--days' || args[i - 1] === '--top')
if (!known || !(days > 0) || !(top > 0)) {
  process.stderr.write('用法：node scripts/test-timings.mjs [--days 7] [--top 20]\n')
  process.exit(2)
}

const dir = timingsDir(process.cwd())
const s = summarize(readRecords(dir, Date.now() - days * 24 * 60 * 60 * 1000))
const sec = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`)
const row = (r) => `  ${sec(r.medianMs).padStart(8)}  ${String(r.runs).padStart(4)} 次  失败 ${String(r.failed).padStart(3)}  ${r.file}${r.name ? ` > ${r.name}` : ''}`
const print = (text) => void process.stdout.write(`${text}\n`)
const section = (title, lines) => print(`\n${title}\n${lines.length > 0 ? lines.join('\n') : '  （无）'}`)

print(`最近 ${days} 天：${s.records} 份记录（${dir}）`)
section('整体用时（中位）', s.totals.map((t) => `  ${sec(t.medianMs).padStart(8)}  ${String(t.runs).padStart(4)} 次  ${t.kind}`))
section(`最慢的文件（中位用时，前 ${top}）`, s.files.slice(0, top).map(row))
section(`最慢的用例（中位用时，前 ${top}；只统计超过 300ms 和失败的运行）`, s.cases.slice(0, top).map(row))
section('失败过的文件', s.files.filter((f) => f.failed > 0).sort((a, b) => b.failed - a.failed).slice(0, top).map(row))
section('偶发失败（同一提交先失败、之后通过）', s.flaky.slice(-top).map((f) => `  ${f.commit.slice(0, 8)}  ${f.file}${f.name ? ` > ${f.name}` : ''}（失败 ${f.failedAt}，通过 ${f.passedAt}）`))
