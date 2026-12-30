import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { diffSummary, MONITOR_DEFAULTS, MonitorStore } from '../../../src/main/monitor/monitorStore'

describe('diffSummary', () => {
  it('行级增删计数，附最多 3 行变化内容', () => {
    expect(diffSummary('a\nb\nc\n', 'a\nB\nc\n')).toBe('+1/-1 行：- b ｜ + B')
    expect(diffSummary('x\n', 'x\n')).toBe('+0/-0 行')
    expect(diffSummary('', 'l1\nl2\nl3\nl4\nl5')).toContain('+5/')
  })
})

describe('MonitorStore（TK-120）', () => {
  let dir: string
  let tick: number
  let store: MonitorStore
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'monitor-store-'))
    tick = Date.parse('2026-11-17T08:00:00.000Z')
    store = new MonitorStore(dir, () => new Date((tick += 1000)))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('create：文件布局、默认节流、approved=false；重名（含已归档）拒绝', async () => {
    const c = await store.create('demo-log', { script: 'tail -F app.log', instructions: '出现 ERROR 就建任务', createdBy: 'architect' })
    expect(c).toMatchObject({ enabled: true, approved: false, ...MONITOR_DEFAULTS, createdBy: 'architect' })
    const files = await readdir(join(dir, 'monitors', 'demo-log'))
    expect(files.sort()).toEqual(['history', 'instructions.md', 'monitor.json', 'watch.sh'])
    expect(await readFile(store.scriptPath('demo-log'), 'utf8')).toBe('tail -F app.log\n')
    await expect(store.create('demo-log', { script: 'x', instructions: 'y', createdBy: 'a' })).rejects.toThrow('已存在')
    await store.archive('demo-log')
    await expect(store.create('demo-log', { script: 'x', instructions: 'y', createdBy: 'a' })).rejects.toThrow('已存在')
  })

  it('update：改脚本 / 处理要求把旧版本写入 history（带时间戳），无变化不写；返回 diff 摘要', async () => {
    await store.create('w', { script: 'echo 1', instructions: 'v1', createdBy: 'a' })
    const r1 = await store.update('w', { script: 'echo 2' })
    expect(r1).toMatchObject({ scriptChanged: true, instructionsChanged: false })
    expect(r1.summary[0]).toContain('脚本 +1/-1 行')
    const r2 = await store.update('w', { instructions: 'v2', script: 'echo 2' })
    expect(r2).toMatchObject({ scriptChanged: false, instructionsChanged: true })
    expect((await store.update('w', { instructions: 'v2' })).summary).toEqual([])
    const hist = await store.history('w')
    expect(hist.map((h) => h.kind).sort()).toEqual(['instructions', 'script'])
    const script = hist.find((h) => h.kind === 'script')
    expect(script?.version).toMatch(/^\d{8}T\d+Z$/)
    expect(await store.readHistory('w', 'script', script?.version ?? '')).toBe('echo 1\n')
    await expect(store.readHistory('w', 'script', '../../etc')).rejects.toThrow('不合法')
    await expect(store.readHistory('w', 'script', '20200101T000000000Z')).rejects.toThrow('没有')
  })

  it('工作目录迁移说明：同样的话只记一次，批准状态保留（TK-660）', async () => {
    await store.create('m-1', { script: 'true', instructions: 'x', createdBy: 'architect', approved: true })
    expect(await store.setWorkdirNote('m-1', '原因')).toBe(true)
    expect(await store.setWorkdirNote('m-1', '原因')).toBe(false)
    expect((await store.get('m-1')).config).toMatchObject({ approved: true, workdirNote: '原因' })
  })

  it('节流参数校验；enabled 启停；approve；archive 后不能改', async () => {
    await store.create('w', { script: 's', instructions: 'i', createdBy: 'a' })
    await expect(store.update('w', { debounceSec: 0 })).rejects.toThrow('debounceSec')
    await expect(store.update('w', { maxBatchLines: 1.5 })).rejects.toThrow('maxBatchLines')
    const r = await store.update('w', { enabled: false, minIntervalSec: 0 })
    expect(r.config).toMatchObject({ enabled: false, minIntervalSec: 0 })
    expect((await store.approve('w')).approved).toBe(true)
    const a = await store.archive('w')
    expect(a).toMatchObject({ archived: true, enabled: false })
    await expect(store.update('w', { script: 'x' })).rejects.toThrow('已归档')
    await expect(store.approve('w')).rejects.toThrow('已归档')
    expect(await store.list()).toHaveLength(0)
    expect(await store.list({ includeArchived: true })).toHaveLength(1)
  })

  it('不存在的 Monitor 报错', async () => {
    await expect(store.get('nope')).rejects.toThrow('不存在')
    expect(await store.names()).toEqual([])
  })

  describe('Monitor 编号迁移（M-n，D-56）', () => {
    const rawCfg = (createdAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ enabled: true, approved: true, debounceSec: 30, minIntervalSec: 120, maxBatchLines: 500, createdBy: 'a', createdAt, updatedAt: createdAt, ...extra })
    const seed = async (name: string, createdAt: string, extra: Record<string, unknown> = {}): Promise<void> => {
      await store.create(name, { script: 's', instructions: 'i', createdBy: 'a' })
      await writeFile(join(dir, 'monitors', name, 'monitor.json'), JSON.stringify(rawCfg(createdAt, extra)))
    }

    it('按创建时间分配 M-n，旧名字作显示名；备份 monitor.json；幂等；已归档的占号；新建接着往后', async () => {
      await seed('b-mon', '2026-11-02T00:00:00Z')
      await seed('a-mon', '2026-11-01T00:00:00Z')
      await seed('gone', '2026-11-03T00:00:00Z', { archived: true, enabled: false })
      expect(await store.migrateIdentities()).toEqual(['a-mon → M-1', 'b-mon → M-2', 'gone → M-3'])
      expect((await store.get('a-mon')).config).toMatchObject({ monitorId: 1, displayName: 'a-mon' })
      expect((await store.get('gone')).config).toMatchObject({ monitorId: 3, displayName: 'gone' })
      expect((await readdir(join(dir, 'monitors', 'a-mon'))).some((f) => f.startsWith('monitor.json.bak-'))).toBe(true)
      expect(await store.migrateIdentities()).toEqual([])
      expect(await store.nextMonitorId()).toBe(4)
    })

    it('rename 只改显示名，不动编号与内部名', async () => {
      await seed('a-mon', '2026-11-01T00:00:00Z')
      await store.migrateIdentities()
      const r = await store.rename('a-mon', '日志监视')
      expect(r.before).toBe('a-mon')
      expect(r.config).toMatchObject({ monitorId: 1, displayName: '日志监视' })
    })
  })
})
