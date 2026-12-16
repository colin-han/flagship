import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EventLog } from '../../../src/main/store/eventLog'
import { IssuesService } from '../../../src/main/controller/issues'

/**
 * 统一告警出口（本机看板 TK-27）：级别判定、issueKey 合并、已跟踪降级、autoHandled 降级、
 * 「知道了」与「已恢复」。注入时钟，不依赖真实耗时。
 */

let dir: string
let events: EventLog
let issues: IssuesService
let nowMs: number
const openTasks = new Set<string>()
const openDiscussions = new Set<string>()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fl-issues-'))
  events = new EventLog(dir)
  nowMs = Date.parse('2026-12-15T12:00:00.000Z')
  issues = new IssuesService({
    dir,
    events,
    now: () => nowMs,
    taskOpen: async (id) => openTasks.has(id),
    discussionOpen: async (id) => openDiscussions.has(id)
  })
})

afterEach(() => {
  events.removeAllListeners()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const tick = async (): Promise<void> => {
  nowMs += 60_000
}
const list = async (): Promise<Array<{ kind: string; level?: string; issueKey?: string; trackedBy?: string[]; repeat?: { count: number; since: string }; inputSeq?: number; text: string }>> =>
  (await events.list()).map((e) => ({ kind: e.kind, level: e.level, issueKey: e.issueKey, trackedBy: e.trackedBy, repeat: e.repeat, inputSeq: e.inputSeq, text: e.text }))

describe('IssuesService.report：级别判定', () => {
  it('已被未结束的任务跟踪（显式 trackedBy）→ notice 且文本附「已由 TK-n 跟踪」', async () => {
    await issues.report({ text: '巡检：已合并的任务不在主工作分支：TK-2 标记为已合并，但分支不在主工作分支中', issueKey: 'k1', trackedBy: ['TK-2'] })
    const es = await list()
    expect(es).toHaveLength(1)
    expect(es[0].kind).toBe('notice')
    expect(es[0].level).toBe('warn')
    expect(es[0].trackedBy).toEqual(['TK-2'])
    expect(es[0].text).toContain('已由 TK-2 跟踪')
  })

  it('从文本解析 TK-n / D-n 并查看板状态：未结束 → 降级；已结束 → 不算跟踪', async () => {
    openTasks.add('TK-3')
    await issues.report({ text: '任务 TK-3 的分支不在主工作分支中', issueKey: 'a', level: 'error' })
    // TK-99 不在看板（视为已结束）、D-4 已定论 → 没有跟踪，error 保持 error
    await issues.report({ text: 'TK-99 标记为已合并，但分支不在主工作分支中（D-4 已定论）', issueKey: 'b', level: 'error' })
    const es = await list()
    expect(es[0].kind).toBe('notice')
    expect(es[0].trackedBy).toEqual(['TK-3'])
    expect(es[1].kind).toBe('error')
    expect(es[1].trackedBy).toBeUndefined()
  })

  it('autoHandled → notice（不允许是 error）', async () => {
    await issues.report({ text: '向 triage 注入消息失败', issueKey: 'k2', level: 'error', autoHandled: '已保留在队列中，稍后重试' })
    const es = await list()
    expect(es[0].kind).toBe('notice')
    expect(es[0].level).toBe('warn')
    expect(es[0].text).toContain('已保留在队列中，稍后重试')
  })

  it('无跟踪、无自动处理：首次保持 error；同一 issueKey 重复 → notice/info 且 repeat 递增', async () => {
    await issues.report({ text: '用户输入 #5 没有被转发', issueKey: 'k3', level: 'error' })
    await tick()
    await issues.report({ text: '用户输入 #5 没有被转发', issueKey: 'k3', level: 'error' })
    await tick()
    await issues.report({ text: '用户输入 #5 没有被转发', issueKey: 'k3', level: 'error' })
    const es = await list()
    expect(es[0].kind).toBe('error')
    expect(es[1].kind).toBe('notice')
    expect(es[1].level).toBe('info')
    expect(es[1].repeat).toEqual({ count: 2, since: '2026-12-15T12:00:00.000Z' })
    expect(es[1].text).toContain('第 2 次')
    expect(es[2].repeat).toEqual({ count: 3, since: '2026-12-15T12:00:00.000Z' })
    // error 事件也带 issueKey，重复的 notice 也带
    expect(es.every((e) => e.issueKey === 'k3')).toBe(true)
  })

  it('缺省 issueKey 用规范化文本（去掉数字）推导，同一问题重复也能合并', async () => {
    await issues.report({ text: '会话 x 失败：第 1 次拉起失败' })
    await tick()
    await issues.report({ text: '会话 x 失败：第 2 次拉起失败' })
    const es = await list()
    expect(es[0].issueKey).toBe(es[1].issueKey)
    expect(es[0].kind).toBe('error')
    expect(es[1].kind).toBe('notice')
  })

  it('用户点过「知道了」的 issueKey 重复出现不再 error', async () => {
    await issues.report({ text: '问题 A', issueKey: 'k4', level: 'error' })
    await issues.acknowledge('k4')
    await tick()
    await issues.report({ text: '问题 A', issueKey: 'k4', level: 'error' })
    const es = await list()
    expect(es[0].kind).toBe('error')
    expect(es[1].kind).toBe('notice')
    expect(es[1].level).toBe('info')
  })

  it('resolve 写「已恢复」的 info 并清掉累计：再次出现按首次处理', async () => {
    await issues.report({ text: 'MCP 服务异常', issueKey: 'k5', level: 'error' })
    await issues.resolve('k5', 'MCP 服务异常')
    await tick()
    await issues.report({ text: 'MCP 服务异常', issueKey: 'k5', level: 'error' })
    const es = await list()
    expect(es[1].kind).toBe('notice')
    expect(es[1].level).toBe('info')
    expect(es[1].text).toContain('已恢复')
    expect(es[2].kind).toBe('error')
    expect(es[2].repeat).toBeUndefined()
    expect((JSON.parse(readFileSync(join(dir, 'issues.json'), 'utf8')) as { issues: Record<string, { count: number; resolved?: boolean }> }).issues.k5.count).toBe(1)
  })

  it('warn 级别的问题重复报也降为 notice（不产生 error 事件）', async () => {
    await issues.report({ text: '命令长时间运行', issueKey: 'k6', level: 'warn' })
    await tick()
    await issues.report({ text: '命令长时间运行', issueKey: 'k6', level: 'warn' })
    const es = await list()
    expect(es.every((e) => e.kind === 'notice')).toBe(true)
    expect(es.every((e) => e.level !== undefined)).toBe(true)
  })

  it('状态文件持久化：跨实例（app 重启）累计不丢', async () => {
    await issues.report({ text: '问题 B', issueKey: 'k7', level: 'error' })
    const second = new IssuesService({ dir, events, now: () => nowMs, taskOpen: async () => false, discussionOpen: async () => false })
    await second.report({ text: '问题 B', issueKey: 'k7', level: 'error' })
    const es = await list()
    expect(es[0].kind).toBe('error')
    expect(es[1].kind).toBe('notice')
  })
})

describe('验收场景：模拟一轮告警输入（本机看板 TK-27）', () => {
  it('「不在主工作分支」「MCP 进程长时间运行」「会话失败自动拉起中」「用户输入未转发」里只有未转发是 error', async () => {
    // 1. merged 任务的分支不在主工作分支：文本带 TK-2，任务已 merged（已结束）→ 提示类 notice warn
    await issues.report({ text: '巡检：已合并的任务不在主工作分支：TK-2 标记为已合并，但分支 task/TK-2 不在主工作分支中', issueKey: 'p:p:task-merged-missing:TK-2', level: 'warn' })
    // 2. MCP 服务进程长时间运行（经 procScan 排除后根本不会上报；这里验证 warn 也不是 error）
    await issues.report({ text: '巡检：命令长时间运行：x 下的命令 npx @playwright/mcp@latest 已运行 30 分钟', issueKey: 'p:p:longcmd', level: 'warn' })
    // 3. 会话失败后自动拉起中：autoHandled → notice warn
    await issues.report({ text: '自动拉起 alpha-worker-1 失败（第 1/3 次）：超时', issueKey: 'auto-recover', level: 'warn', autoHandled: '自动拉起中，稍后自动重试' })
    // 4. 用户输入未转发：无跟踪、无自动处理 → 保持 error
    await issues.report({ text: '用户输入 #9 超过 2 分钟没有被转发（triage 可能没有处理）', issueKey: 'undelivered:p:9', level: 'error', inputSeq: 9 })
    const es = await list()
    const errs = es.filter((e) => e.kind === 'error')
    expect(errs).toHaveLength(1)
    expect(errs[0].text).toContain('用户输入 #9')
    expect(errs[0].inputSeq).toBe(9)
    // 其余三条都是 notice，会话 / 环境类带 warn 级别
    expect(es.filter((e) => e.kind === 'notice')).toHaveLength(3)
  })
})
