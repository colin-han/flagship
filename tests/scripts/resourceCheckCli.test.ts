import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../helpers/timeouts'

/** scripts/resource-check.mjs 命令行（yarn e2e 的第一步）：真实运行，锁文件位置经环境变量指向临时目录。 */
const CHECK = resolve(__dirname, '../../scripts/resource-check.mjs')
const T = REAL_PROCESS_TIMEOUT_MS

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fl-rescheck-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = (files: string[]) => spawnSync(process.execPath, [CHECK], { encoding: 'utf8', env: { ...process.env, FLAGSHIP_RESOURCE_LOCK_FILES: files.join(':') } })

describe('resource-check.mjs', () => {
  it('锁文件不存在：退出码 0', () => {
    const r = run([join(dir, 'missing.json')])
    expect(r.status).toBe(0)
  }, T)

  it('独占中：退出码 1，stderr 说明原因与预计恢复时间', () => {
    const p = join(dir, 'resource-locks.json')
    const end = new Date(Date.now() + 3600_000).toISOString()
    writeFileSync(p, JSON.stringify({ version: 1, nextRequestId: 2, requests: [{ id: 'XR-1', project: 'demo', task: 'TK-9' }], states: [{ resource: 'local:compute', phase: 'exclusive', request: 'XR-1', windowEnd: end }], history: [] }))
    const r = run([p])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('独占中（demo TK-9）')
    expect(r.stderr).toContain('恢复共享')
  }, T)
})
