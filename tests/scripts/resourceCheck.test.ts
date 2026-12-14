import { describe, expect, it } from 'vitest'
import { checkLocks, lockFilePaths } from '../../scripts/resource-check-lib.mjs'

/** e2e 启动前的资源锁检查（TK-492，resources.md §6.1 / §10-4） */
const NOW = Date.parse('2026-12-10T21:00:00')
const later = new Date(NOW + 3 * 3600_000).toISOString()
const earlier = new Date(NOW - 60_000).toISOString()
const file = (state: Record<string, unknown>): { path: string; content: string } => ({
  path: '/data/Flagship/resource-locks.json',
  content: JSON.stringify({ version: 1, nextRequestId: 2, requests: [{ id: 'XR-1', project: 'demo', task: 'TK-9' }], states: [{ resource: 'local:compute', ...state }], history: [] })
})

describe('resource-check（e2e 前置检查）', () => {
  it('共享 / 没有锁文件 / 损坏的文件：放行', () => {
    expect(checkLocks([], NOW)).toEqual({ ok: true })
    expect(checkLocks([file({ phase: 'shared' })], NOW)).toEqual({ ok: true })
    expect(checkLocks([{ path: '/x', content: '{bad' }], NOW)).toEqual({ ok: true })
  })

  it('独占中：拒绝，并说明持有者与预计恢复时间', () => {
    const r = checkLocks([file({ phase: 'exclusive', request: 'XR-1', windowEnd: later })], NOW)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.reason).toContain('独占中（demo TK-9）')
    const d = new Date(later)
    expect(r.reason).toContain(`预计 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 恢复共享`)
  })

  it('让出中：同样拒绝', () => {
    const r = checkLocks([file({ phase: 'yielding', request: 'XR-1', windowEnd: later })], NOW)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('让出中')
  })

  it('已过可独占期结束时间的状态视为过期（app 关闭期间没推进），放行', () => {
    expect(checkLocks([file({ phase: 'exclusive', request: 'XR-1', windowEnd: earlier })], NOW)).toEqual({ ok: true })
  })

  it('任一数据目录（正式版 / 开发版）处于独占都拒绝', () => {
    const shared = { ...file({ phase: 'shared' }), path: '/data/Flagship-dev/resource-locks.json' }
    expect(checkLocks([shared, file({ phase: 'exclusive', request: 'XR-1', windowEnd: later })], NOW).ok).toBe(false)
  })

  it('锁文件位置：默认读正式版与开发版两个数据目录；环境变量只用于测试检查本身', () => {
    expect(lockFilePaths({}, 'darwin', '/home/u')).toEqual(['/home/u/Library/Application Support/Flagship/resource-locks.json', '/home/u/Library/Application Support/Flagship-dev/resource-locks.json'])
    expect(lockFilePaths({ XDG_CONFIG_HOME: '/cfg' }, 'linux', '/home/u')).toEqual(['/cfg/Flagship/resource-locks.json', '/cfg/Flagship-dev/resource-locks.json'])
    expect(lockFilePaths({ FLAGSHIP_RESOURCE_LOCK_FILES: '/a.json:/b.json' }, 'darwin', '/home/u')).toEqual(['/a.json', '/b.json'])
  })
})
