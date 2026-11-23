import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateEventRaw, migrateEventsFile, migrateLegacyMonitorData, migrateMonitorDir, migrateProjectKind } from '../../../src/main/migrations/monitorRename'
import { dedupeDisplayNames } from '../../../src/shared/workerIdentity'
import { assignMonitorIdentities } from '../../../src/shared/monitorIdentity'

// 旧名（watcher）只允许出现在迁移代码与本测试里
describe('project.json：sessions[].kind 旧值迁移', () => {
  it('旧 kind 改为 monitor，其余原样；幂等', () => {
    const raw = { sessions: [{ role: 'health-watcher', kind: 'watcher' }, { role: 'w-1', kind: 'worker' }, { role: 'triage' }] }
    const r = migrateProjectKind(raw)
    expect(r.changed).toBe(true)
    expect(r.raw).toEqual({ sessions: [{ role: 'health-watcher', kind: 'monitor' }, { role: 'w-1', kind: 'worker' }, { role: 'triage' }] })
    expect(migrateProjectKind(r.raw).changed).toBe(false)
  })
})

describe('events.jsonl 迁移', () => {
  it('事件类型与 configTargets 的旧值被改写，其余事件不变', () => {
    expect(migrateEventRaw({ seq: 1, kind: 'watcher_created', ref: 'x' })).toEqual({ seq: 1, kind: 'monitor_created', ref: 'x' })
    expect(migrateEventRaw({ seq: 2, kind: 'user_input', configTargets: [{ kind: 'watcher', name: 'a' }, { kind: 'scheduler', name: 'b' }] })).toEqual({
      seq: 2,
      kind: 'user_input',
      configTargets: [{ kind: 'monitor', name: 'a' }, { kind: 'scheduler', name: 'b' }]
    })
    expect(migrateEventRaw({ seq: 3, kind: 'task_updated', text: '提到 watcher_created 的文本不动' })).toBeUndefined()
  })

  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mig-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('文件：改写前备份，幂等；没有旧值时不产生备份', async () => {
    const file = join(dir, 'events.jsonl')
    await writeFile(file, `${JSON.stringify({ seq: 1, kind: 'watcher_run' })}\n${JSON.stringify({ seq: 2, kind: 'task_updated' })}\n`)
    expect(migrateEventsFile(file)).toBe(1)
    expect((await readFile(file, 'utf8')).split('\n').map((l) => (l ? (JSON.parse(l) as { kind: string }).kind : ''))).toEqual(['monitor_run', 'task_updated', ''])
    expect((await readdir(dir)).filter((f) => f.startsWith('events.jsonl.bak-'))).toHaveLength(1)
    expect(migrateEventsFile(file)).toBe(0)
    expect((await readdir(dir)).filter((f) => f.startsWith('events.jsonl.bak-'))).toHaveLength(1)
  })

  it('目录：watchers/ → monitors/，watcher.json → monitor.json；幂等；新旧目录同时存在以新目录为准', async () => {
    await mkdir(join(dir, 'watchers', 'health-watcher'), { recursive: true })
    await writeFile(join(dir, 'watchers', 'health-watcher', 'watcher.json'), '{"enabled":true}')
    await writeFile(join(dir, 'watchers.lock'), '')
    const notes = migrateLegacyMonitorData(dir)
    expect(notes.join('\n')).toContain('watchers/ → monitors/')
    expect(await readFile(join(dir, 'monitors', 'health-watcher', 'monitor.json'), 'utf8')).toBe('{"enabled":true}')
    expect((await readdir(dir)).sort()).toEqual(['monitors', 'monitors.lock'])
    expect(migrateLegacyMonitorData(dir)).toEqual([])
    // 同时存在：以 monitors/ 为准，旧目录保留
    await mkdir(join(dir, 'watchers'), { recursive: true })
    expect(migrateMonitorDir(dir).join('\n')).toContain('以 monitors/ 为准')
    expect(await readdir(join(dir, 'watchers'))).toEqual([])
  })
})

describe('Monitor 编号与显示名去重', () => {
  it('按创建时间分配 M-n；已有编号保留；已归档占号', () => {
    const cfg = (createdAt: string, extra = {}): { createdAt: string; monitorId?: number; displayName?: string } => ({ createdAt, ...extra })
    const r = assignMonitorIdentities([
      { name: 'b', config: cfg('2026-11-02') },
      { name: 'a', config: cfg('2026-11-01') },
      { name: 'old', config: cfg('2026-10-01', { monitorId: 5, displayName: '旧' }) }
    ])
    expect([...r]).toEqual([
      ['a', { monitorId: 6, displayName: 'a' }],
      ['b', { monitorId: 7, displayName: 'b' }]
    ])
  })

  it('重名（不分大小写）：保留先出现的，后面的加 (2)、(3)；超长截断；无重名为空', () => {
    expect(dedupeDisplayNames([{ key: 'a', name: 'X' }, { key: 'b', name: 'Y' }]).size).toBe(0)
    const r = dedupeDisplayNames([
      { key: 'w:1', name: 'Alpha' },
      { key: 'm:1', name: 'alpha' },
      { key: 's:1', name: 'ALPHA' },
      { key: 's:2', name: 'alpha (2)' }
    ])
    expect(Object.fromEntries(r)).toEqual({ 'm:1': 'alpha (3)', 's:1': 'ALPHA (4)' })
    const long = 'x'.repeat(40)
    const out = dedupeDisplayNames([{ key: 'a', name: long }, { key: 'b', name: long }]).get('b') as string
    expect(out).toHaveLength(40)
    expect(out.endsWith(' (2)')).toBe(true)
  })
})
