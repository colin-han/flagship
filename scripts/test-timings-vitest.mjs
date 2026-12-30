// vitest reporter：成套运行结束时写用时记录（见 test-timings-lib.mjs）。只记录，不输出、不改变结果。
import { relative } from 'node:path'
import process from 'node:process'
import { gitInfo, notableCases, suiteKind, writeRecord } from './test-timings-lib.mjs'

/** @param {{ argv?: readonly string[]; env?: Record<string, string | undefined>; write?: typeof writeRecord; info?: typeof gitInfo }} [deps] */
export default function timingsReporter({ argv = process.argv, env = process.env, write = writeRecord, info = gitInfo } = {}) {
  let root = process.cwd()
  let started = Date.now()
  let source = {}
  const kind = suiteKind('vitest', argv, env)
  return {
    onInit(vitest) {
      root = vitest.config.root
    },
    onTestRunStart() {
      started = Date.now()
      if (kind) source = info(root)
    },
    onTestRunEnd(testModules, unhandledErrors, reason) {
      if (!kind || testModules.length === 0) return
      try {
        const files = []
        const cases = []
        for (const m of testModules) {
          const file = relative(root, m.moduleId)
          const tests = [...m.children.allTests()]
          const count = (state) => tests.filter((t) => t.result().state === state).length
          // 同一个文件可能在两组里各跑一遍，按组分开记
          const id = m.project.name === 'real-process' ? `${file} [real-process]` : file
          files.push({ file: id, ms: Math.round(m.diagnostic().duration), tests: tests.length, passed: count('passed'), failed: count('failed'), ok: m.state() !== 'failed' })
          for (const t of tests) cases.push({ file: id, name: t.fullName, ms: Math.round(t.diagnostic()?.duration ?? 0), state: t.result().state })
        }
        write(
          {
            v: 1,
            at: new Date(started).toISOString(),
            kind,
            ...(kind === 'check:merge' ? { part: 'vitest' } : {}),
            ...source,
            durationMs: Date.now() - started,
            complete: reason !== 'interrupted',
            ok: reason === 'passed' && unhandledErrors.length === 0,
            files,
            cases: notableCases(cases)
          },
          { cwd: root }
        )
      } catch (e) {
        process.stderr.write(`[test-timings] 没能整理用时记录（不影响测试结果）：${e instanceof Error ? e.message : String(e)}\n`)
      }
    }
  }
}
