// Playwright reporter：整套 e2e 结束时写用时记录（见 test-timings-lib.mjs）。文件用时是其中各用例用时之和。
import { dirname, relative } from 'node:path'
import process from 'node:process'
import { gitInfo, notableCases, suiteKind, writeRecord } from './test-timings-lib.mjs'

export default class TimingsReporter {
  kind = suiteKind('playwright', process.argv)
  root = process.cwd()
  started = Date.now()
  source = {}
  /** 用例 id → 结果（重试时以最后一次为准） */
  results = new Map()

  printsToStdio() {
    return false
  }

  onBegin(config) {
    this.started = Date.now()
    // rootDir 是 testDir，记录里的路径相对仓库根目录（配置文件所在处）
    this.root = config.configFile ? dirname(config.configFile) : config.rootDir
    if (this.kind) this.source = gitInfo(this.root)
  }

  onTestEnd(test, result) {
    const state = result.status === 'skipped' ? 'skipped' : result.status === test.expectedStatus ? 'passed' : 'failed'
    this.results.set(test.id, {
      file: relative(this.root, test.location.file),
      // titlePath：根、项目、文件、describe…、用例
      name: test.titlePath().slice(3).join(' > '),
      ms: Math.round(result.duration),
      state
    })
  }

  onEnd(result) {
    // 一个用例都没跑（没找到用例、配置加载失败）的不记，免得拉低整体用时
    if (!this.kind || this.results.size === 0) return
    const cases = [...this.results.values()]
    const files = [...new Set(cases.map((c) => c.file))].map((file) => {
      const own = cases.filter((c) => c.file === file)
      const failed = own.filter((c) => c.state === 'failed').length
      return { file, ms: own.reduce((n, c) => n + c.ms, 0), tests: own.length, passed: own.filter((c) => c.state === 'passed').length, failed, ok: failed === 0 }
    })
    writeRecord(
      {
        v: 1,
        at: new Date(this.started).toISOString(),
        kind: this.kind,
        ...this.source,
        durationMs: Date.now() - this.started,
        complete: result.status !== 'interrupted' && result.status !== 'timedout',
        ok: result.status === 'passed',
        files,
        cases: notableCases(cases)
      },
      { cwd: this.root }
    )
  }
}
