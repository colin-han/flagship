import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatInTz, nextRun, nextRuns, validateCron } from '../../../src/main/scheduler/cron'
import { CATCHUP_AFTER_MS, SchedulerService } from '../../../src/main/scheduler/schedulerService'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { splitSchedulerBody } from '../../../src/shared/scheduler'

describe('cron', () => {
  it('按时区计算下次触发：同一 cron 在不同时区对应不同的 UTC 时刻', () => {
    const after = new Date('2026-11-17T00:00:00Z')
    // 上海 UTC+8：09:00 上海 = 01:00 UTC
    expect(nextRun('0 9 * * *', 'Asia/Shanghai', after)?.toISOString()).toBe('2026-11-17T01:00:00.000Z')
    // 纽约 11 月为 EST（UTC-5）：09:00 纽约 = 14:00 UTC
    expect(nextRun('0 9 * * *', 'America/New_York', after)?.toISOString()).toBe('2026-11-17T14:00:00.000Z')
  })

  it('nextRuns 返回严格递增的前 n 次；触发时刻本身不算"之后"', () => {
    const runs = nextRuns('*/30 * * * *', 'UTC', new Date('2026-11-17T10:00:00Z'), 3)
    expect(runs.map((d) => d.toISOString())).toEqual(['2026-11-17T10:30:00.000Z', '2026-11-17T11:00:00.000Z', '2026-11-17T11:30:00.000Z'])
  })

  it('只接受 5 段 cron，非法表达式 / 时区报清晰错误', () => {
    expect(() => validateCron('0 9 * * *')).not.toThrow()
    expect(() => validateCron('*/1 * * * * *')).toThrow('5 段')
    expect(() => validateCron('@daily')).toThrow('5 段')
    expect(() => validateCron('61 * * * *')).toThrow('不合法')
    expect(() => validateCron('0 9 * * *', 'Mars/Base')).toThrow('IANA')
  })

  it('formatInTz 按指定时区格式化', () => {
    expect(formatInTz(new Date('2026-11-17T01:05:00Z'), 'Asia/Shanghai')).toBe('2026-11-17 09:05')
  })
})

describe('SchedulerService', () => {
  let dir: string
  let now: number
  let board: BoardStore
  let events: EventLog
  let svc: SchedulerService

  const at = (iso: string): number => Date.parse(iso)
  const input = { title: '每日合并', cron: '0 9 * * *', tz: 'UTC', task: { title: '合并 develop', body: '## 背景\n合并\n\n## 要做什么\n做', priority: 'P1' as const }, createdBy: 'tm' }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sched-'))
    events = new EventLog(dir)
    board = new BoardStore(dir, events)
    now = at('2026-11-17T08:00:00Z')
    svc = new SchedulerService(dir, events, board, () => now, () => ['architect', 'health-watcher'])
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('create：写 schedulers/S-1-*.md，带下次触发时间与空运行记录', async () => {
    const s = await svc.create(input)
    expect(s.id).toBe('S-1')
    expect(s.nextRunAt).toBe('2026-11-17T09:00:00.000Z')
    expect(s.skipIfOpen).toBe(true)
    const files = await readdir(join(dir, 'schedulers'))
    expect(files[0]).toMatch(/^S-1-.*\.md$/)
    expect(await readFile(join(dir, 'schedulers', files[0]), 'utf8')).toContain('## 运行记录')
    expect((await svc.create(input)).id).toBe('S-2')
  })

  it('到点生成任务：标题带时间、正文追加来源、createdBy=scheduler:S-n，并推进下次触发', async () => {
    await svc.create(input)
    expect(await svc.tick()).toHaveLength(0) // 还没到点
    now = at('2026-11-17T09:00:10Z')
    const fired = await svc.tick()
    expect(fired).toHaveLength(1)
    const t = await board.getTask('TK-1')
    expect(t.title).toBe('合并 develop (2026-11-17 09:00)')
    expect(t.createdBy).toBe('scheduler:S-1')
    expect(t.priority).toBe('P1')
    expect(t.status).toBe('todo')
    expect(t.body).toContain('由计划任务 S-1（s-1）生成')
    expect(t.body).toContain('## 要做什么')
    const s = await svc.get('S-1')
    expect(s.lastTaskId).toBe('TK-1')
    expect(s.nextRunAt).toBe('2026-11-18T09:00:00.000Z')
    expect(splitSchedulerBody(s.body).log).toContain('触发：生成 TK-1')
    expect(await svc.tick()).toHaveLength(0) // 同一次触发不会重复
    expect((await events.list()).some((e) => e.kind === 'scheduler_run' && e.ref === 'S-1')).toBe(true)
  })

  it('任务模板的级别（D-40）：生成的任务带 level；update 可改；旧模板的 complexity / clarity 读取时换算', async () => {
    await svc.create({ ...input, task: { ...input.task, level: 2 } })
    expect((await svc.get('S-1')).task.level).toBe(2)
    expect((await svc.runNow('S-1', 'tm')).task?.level).toBe(2)
    await svc.update('S-1', 'tm', { task: { level: 5 } })
    expect((await svc.get('S-1')).task.level).toBe(5)
    // 旧模板
    await svc.create(input)
    const files = await readdir(join(dir, 'schedulers'))
    const f = join(dir, 'schedulers', files.find((x) => x.startsWith('S-2-')) as string)
    const raw = await readFile(f, 'utf8')
    await writeFile(f, raw.replace('priority: P1', 'priority: P1\n  complexity: low\n  clarity: judgment\n  expedite: true'))
    const s2 = await svc.get('S-2')
    expect(s2.task).toEqual({ title: '合并 develop', priority: 'P1', level: 4 })
  })

  it('skipIfOpen：上次生成的任务未结束则跳过并记录；结束后恢复生成；关闭 skipIfOpen 则不跳过', async () => {
    await svc.create(input)
    now = at('2026-11-17T09:00:05Z')
    await svc.tick()
    now = at('2026-11-18T09:00:05Z')
    const skipped = await svc.tick()
    expect(skipped[0].result.skipped).toContain('TK-1')
    expect(await board.listTasks()).toHaveLength(1)
    const s = await svc.get('S-1')
    expect(s.lastTaskId).toBe('TK-1')
    expect(s.nextRunAt).toBe('2026-11-19T09:00:00.000Z')
    expect(splitSchedulerBody(s.body).log).toContain('跳过')

    await board.updateTask('TK-1', 'x', { status: 'cancelled' })
    now = at('2026-11-19T09:00:05Z')
    expect((await svc.tick())[0].result.task?.id).toBe('TK-2')

    await svc.update('S-1', 'u', { skipIfOpen: false })
    now = at('2026-11-20T09:00:05Z')
    expect((await svc.tick())[0].result.task?.id).toBe('TK-3')
  })

  it('app 关闭期间错过多次触发：启动后只补一次并注明"补跑"', async () => {
    await svc.create({ ...input, cron: '0 * * * *', skipIfOpen: false })
    now = at('2026-11-17T20:30:00Z') // 错过 09:00 ~ 20:00 共 12 次
    const fired = await svc.tick()
    expect(fired).toHaveLength(1)
    expect(await board.listTasks()).toHaveLength(1)
    const s = await svc.get('S-1')
    expect(splitSchedulerBody(s.body).log).toContain('补跑')
    expect(s.nextRunAt).toBe('2026-11-17T21:00:00.000Z')
    expect(await svc.tick()).toHaveLength(0)
    expect(CATCHUP_AFTER_MS).toBeGreaterThan(30_000)
  })

  it('停用 / 归档后不再触发；重新启用重算下次触发时间（不补跑停用期间）', async () => {
    await svc.create({ ...input, cron: '*/1 * * * *' })
    await svc.update('S-1', 'u', { enabled: false })
    now += 10 * 60_000
    expect(await svc.tick()).toHaveLength(0)
    expect(await board.listTasks()).toHaveLength(0)
    const re = await svc.update('S-1', 'u', { enabled: true })
    expect(Date.parse(re.nextRunAt ?? '')).toBeGreaterThan(now)
    expect(await svc.tick()).toHaveLength(0)

    const archived = await svc.archive('S-1', 'u')
    expect(archived.archived).toBe(true)
    expect(archived.enabled).toBe(false)
    now += 10 * 60_000
    expect(await svc.tick()).toHaveLength(0)
    expect(await svc.list()).toHaveLength(0)
    expect(await svc.list({ includeArchived: true })).toHaveLength(1)
    await expect(svc.update('S-1', 'u', { enabled: true })).rejects.toThrow('已归档')
    await expect(svc.runNow('S-1', 'u')).rejects.toThrow('已归档')
  })

  it('runNow 不影响下次触发时间，不受 skipIfOpen 限制', async () => {
    const s0 = await svc.create(input)
    const a = await svc.runNow('S-1', 'user')
    const b = await svc.runNow('S-1', 'user')
    expect(a.task?.id).toBe('TK-1')
    expect(b.task?.id).toBe('TK-2')
    const s = await svc.get('S-1')
    expect(s.nextRunAt).toBe(s0.nextRunAt)
    expect(splitSchedulerBody(s.body).log).toContain('手动运行（user）')
  })

  it('update：改 cron 重算下次触发，改模板正文保留运行记录，非法 cron 不落盘', async () => {
    await svc.create(input)
    await svc.runNow('S-1', 'u')
    const s = await svc.update('S-1', 'u', { cron: '0 10 * * *', task: { body: '新正文', priority: 'P0' } })
    expect(s.nextRunAt).toBe('2026-11-17T10:00:00.000Z')
    expect(s.task.priority).toBe('P0')
    const { template, log } = splitSchedulerBody(s.body)
    expect(template).toBe('新正文')
    expect(log).toContain('手动运行')
    await expect(svc.update('S-1', 'u', { cron: 'nope' })).rejects.toThrow('5 段')
    expect((await svc.get('S-1')).cron).toBe('0 10 * * *')
  })

  describe('名字（TK-149）', () => {
    it('缺省 s-<n>；可指定；格式 / 与会话或 watcher 重名 / 与其他计划任务重名都被拒绝', async () => {
      expect((await svc.create(input)).name).toBe('s-1')
      expect((await svc.create({ ...input, name: 'daily-merge' })).name).toBe('daily-merge')
      await expect(svc.create({ ...input, name: 'Bad Name' })).rejects.toThrow('名字不合法')
      await expect(svc.create({ ...input, name: 'x' })).rejects.toThrow('名字不合法')
      await expect(svc.create({ ...input, name: 'health-watcher' })).rejects.toThrow('重名')
      await expect(svc.create({ ...input, name: 'architect' })).rejects.toThrow('重名')
      await expect(svc.create({ ...input, name: 'daily-merge' })).rejects.toThrow('已被 S-2 使用')
    })
    it('update 可改名（同样校验）；改回自己的名字不算冲突；归档后名字可复用', async () => {
      await svc.create({ ...input, name: 'aa' })
      await svc.create({ ...input, name: 'bb' })
      expect((await svc.update('S-1', 'u', { name: 'cc' })).name).toBe('cc')
      await expect(svc.update('S-1', 'u', { name: 'bb' })).rejects.toThrow('已被 S-2 使用')
      await expect(svc.update('S-1', 'u', { name: 'health-watcher' })).rejects.toThrow('重名')
      expect((await svc.update('S-1', 'u', { name: 'cc' })).name).toBe('cc')
      await svc.archive('S-2', 'u')
      expect((await svc.update('S-1', 'u', { name: 'bb' })).name).toBe('bb')
      expect((await events.list()).some((e) => e.text.includes('改名 aa → cc'))).toBe(true)
    })
    it('旧数据缺名字：加载时补成 s-<n>', async () => {
      await svc.create(input)
      const file = join(dir, 'schedulers', (await readdir(join(dir, 'schedulers')))[0])
      await writeFile(file, (await readFile(file, 'utf8')).replace(/^name: .*\n/m, ''))
      expect((await svc.get('S-1')).name).toBe('s-1')
      expect((await svc.list())[0].name).toBe('s-1')
    })
  })
})
