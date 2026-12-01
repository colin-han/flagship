import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_REQUEST_TTL_MS, AGENT_GRANT_TTL_MS, sameJson, type AgentOp, type JsonValue } from '../../src/shared/agentControl'
import { AGENT_REQUESTS_FILE, AgentControlService, type AgentControlDeps, type AgentToolHandler } from '../../src/main/agentControl/agentControlService'
import { disabledValue, planSessionUpdate, sessionUpdateHandler, type SessionUpdateDeps } from '../../src/main/agentControl/sessionUpdate'
import type { AgentWriteDeps } from '../../src/main/controller/agentControlOps'
import { assertAgentWriter, registerAgentTools } from '../../src/main/mcp/agentTools'
import type { SessionConfig } from '../../src/shared/types'
import type { SessionPatch } from '../../src/main/project/workers'
import { classifyEvent } from '../../src/main/notifier'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { ProjectConfig } from '../../src/shared/types'

/** 内存里的「字段表」：target.field → 值；可注入写入失败 */
function fieldStore(init: Record<string, JsonValue>) {
  const values: Record<string, JsonValue> = { ...init }
  const failOn = new Set<string>()
  const writes: string[] = []
  const handler: AgentToolHandler = {
    tool: 'flagship_test',
    read: async (op) => values[`${op.target}.${op.field}`] ?? null,
    write: async (op, v) => {
      const k = `${op.target}.${op.field}`
      if (failOn.has(k)) throw new Error(`写 ${k} 失败`)
      writes.push(`${k}=${JSON.stringify(v)}`)
      values[k] = v
    }
  }
  return { values, failOn, writes, handler }
}

const op = (target: string, field: string, before: JsonValue, after: JsonValue): AgentOp => ({ target, targetLabel: target, field, fieldLabel: field, before, after })

describe('AgentControlService（TK-356 确认框架）', () => {
  let dir: string
  let now: number
  let injected: Array<{ session: string; key: string; text: string }>
  let timeline: Array<{ kind: string; ref: string; text: string }>
  let changes: number
  let epoch: string | undefined
  let fs: ReturnType<typeof fieldStore>

  const make = (over: Partial<AgentControlDeps> = {}): AgentControlService =>
    new AgentControlService({
      dir,
      project: () => ({ slug: 'alpha', name: 'Alpha' }),
      handler: (tool) => (tool === 'flagship_test' ? fs.handler : undefined),
      inject: (session, key, text) => injected.push({ session, key, text }),
      timeline: async (e) => {
        timeline.push({ kind: e.kind, ref: e.ref, text: e.text })
      },
      onChange: () => {
        changes += 1
      },
      sessionEpoch: () => epoch,
      now: () => now,
      setTimer: () => 0,
      clearTimer: () => undefined,
      log: () => undefined,
      ...over
    })

  const submit = (svc: AgentControlService, ops: AgentOp[], level: 'R1' | 'R2' = 'R1') =>
    svc.submit({ caller: 'flagship-architect', callerLabel: 'W-0（Architect）', tool: 'flagship_test', level, ops, reason: '测试' })

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agent-control-'))
    now = Date.parse('2026-12-01T10:00:00Z')
    injected = []
    timeline = []
    changes = 0
    epoch = 'bg-1'
    fs = fieldStore({ 'w-2.name': 'a', 'w-2.limit': 200_000 })
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('提交后进入待确认：编号 C-n 自增、写时间线卡片、持久化（重启后仍在）', async () => {
    const svc = make()
    const r1 = await submit(svc, [op('w-2', 'name', 'a', 'b')])
    const r2 = await submit(svc, [op('w-2', 'limit', 200_000, 300_000)])
    expect([r1.id, r2.id]).toEqual(['C-1', 'C-2'])
    expect(r1.status).toBe('pending')
    expect(r1.expiresAt).toBe(new Date(now + AGENT_REQUEST_TTL_MS).toISOString())
    expect(timeline.map((t) => t.kind)).toEqual(['agent_request', 'agent_request'])
    expect(timeline[0].text).toMatch(/^请求确认 flagship_test（R1）：w-2 name：a → b；理由：测试/)
    expect(fs.writes).toEqual([]) // 没确认之前不执行
    expect(changes).toBe(2) // 每个待确认请求都推给界面
    const reloaded = make()
    expect((await reloaded.list()).map((r) => `${r.id}:${r.status}`)).toEqual(['C-1:pending', 'C-2:pending'])
    expect((await submit(reloaded, [op('w-2', 'name', 'a', 'c')])).id).toBe('C-3')
    expect(JSON.parse(await readFile(join(dir, AGENT_REQUESTS_FILE), 'utf8')).nextSeq).toBe(4)
  })

  it('允许后执行并通知调用者；已处理的请求不能再处理', async () => {
    const svc = make()
    const r = await submit(svc, [op('w-2', 'name', 'a', 'b'), op('w-2', 'limit', 200_000, 300_000)])
    const done = await svc.decide(r.id, { approve: true, note: '好的' })
    expect(done.status).toBe('approved')
    expect(fs.values).toMatchObject({ 'w-2.name': 'b', 'w-2.limit': 300_000 })
    expect(injected).toHaveLength(1)
    expect(injected[0].session).toBe('flagship-architect')
    expect(injected[0].text).toMatch(/^\[flagship-event\] C-1（flagship_test） 已允许并执行；用户备注：好的。已生效：/)
    expect(timeline.at(-1)).toMatchObject({ kind: 'agent_result', ref: 'C-1' })
    await expect(svc.decide(r.id, { approve: false })).rejects.toThrow(/已处理/)
  })

  it('拒绝：不改动，通知调用者（带备注）', async () => {
    const svc = make()
    const r = await submit(svc, [op('w-2', 'name', 'a', 'b')])
    const done = await svc.decide(r.id, { approve: false, note: '先别改' })
    expect(done.status).toBe('rejected')
    expect(fs.values['w-2.name']).toBe('a')
    expect(injected[0].text).toContain('C-1（flagship_test） 已被用户拒绝，备注：先别改')
  })

  it('stale：执行前发现当前值与「改前」不同，整体作废、不做任何改动', async () => {
    const svc = make()
    const r = await submit(svc, [op('w-2', 'limit', 200_000, 300_000), op('w-2', 'name', 'a', 'b')])
    fs.values['w-2.name'] = 'x' // 用户在界面上先改了
    const done = await svc.decide(r.id, { approve: true })
    expect(done.status).toBe('stale')
    expect(fs.writes).toEqual([])
    expect(done.result).toContain('w-2 name 当前为 x，发起时为 a')
    expect(injected[0].text).toMatch(/C-1（flagship_test） 已作废：目标已变化/)
  })

  it('多项改动执行失败：回滚已生效的部分，报告失败', async () => {
    const svc = make()
    const r = await submit(svc, [op('w-2', 'name', 'a', 'b'), op('w-2', 'limit', 200_000, 300_000)])
    fs.failOn.add('w-2.limit')
    const done = await svc.decide(r.id, { approve: true })
    expect(done.status).toBe('failed')
    expect(fs.values).toMatchObject({ 'w-2.name': 'a', 'w-2.limit': 200_000 })
    expect(fs.writes).toEqual(['w-2.name="b"', 'w-2.name="a"'])
    expect(done.rollbackFailures).toBeUndefined()
    expect(injected[0].text).toMatch(/执行失败：w-2 limit：200000 → 300000 失败：写 w-2.limit 失败；已生效的部分已回滚/)
  })

  it('回滚也失败时列出未能回滚的改动', async () => {
    const svc = make()
    const r = await submit(svc, [op('w-2', 'name', 'a', 'b'), op('w-2', 'limit', 200_000, 300_000)])
    const write = fs.handler.write
    let n = 0
    fs.handler.write = async (o, v, actor) => {
      n += 1
      if (n >= 2) throw new Error('坏了')
      await write(o, v, actor)
    }
    const done = await svc.decide(r.id, { approve: true })
    expect(done.status).toBe('failed')
    expect(done.rollbackFailures).toEqual(['w-2 name：a → b（坏了）'])
  })

  it('30 分钟没有处理作废并通知；作废后不能再允许', async () => {
    const svc = make()
    const r = await submit(svc, [op('w-2', 'name', 'a', 'b')])
    now += AGENT_REQUEST_TTL_MS - 1
    await svc.sweep()
    expect((await svc.get(r.id))?.status).toBe('pending')
    now += 1
    await svc.sweep()
    expect((await svc.get(r.id))?.status).toBe('expired')
    expect(injected[0].text).toContain('C-1（flagship_test） 已作废：30 分钟内没有处理')
    await expect(svc.decide(r.id, { approve: true })).rejects.toThrow(/已处理（expired）/)
    expect(fs.writes).toEqual([])
  })

  it('R1 勾选免确认：30 分钟内同会话同工具直接执行（结果同步返回、不注入）；过期后恢复确认', async () => {
    const svc = make()
    const r = await submit(svc, [op('w-2', 'name', 'a', 'b')])
    await svc.decide(r.id, { approve: true, grant: true })
    expect(svc.grants()).toMatchObject([{ session: 'flagship-architect', tool: 'flagship_test', project: 'alpha', from: 'C-1' }])
    injected = []
    const auto = await submit(svc, [op('w-2', 'name', 'b', 'c')])
    expect(auto.status).toBe('approved')
    expect(auto.decidedBy).toBe('grant')
    expect(auto.viaGrant).toBe('C-1')
    expect(fs.values['w-2.name']).toBe('c')
    expect(injected).toEqual([])
    expect(timeline.find((t) => t.ref === auto.id && t.kind === 'agent_request')?.text).toMatch(/^免确认执行 flagship_test（R1，沿用 C-1 的授权）/)
    now += AGENT_GRANT_TTL_MS
    expect(svc.grants()).toEqual([])
    expect((await submit(svc, [op('w-2', 'name', 'c', 'd')])).status).toBe('pending')
  })

  it('免确认授权：会话重启（epoch 变化）后失效；可以撤销；R2 不授权也不免确认', async () => {
    const svc = make()
    await svc.decide((await submit(svc, [op('w-2', 'name', 'a', 'b')])).id, { approve: true, grant: true })
    epoch = 'bg-2'
    expect((await submit(svc, [op('w-2', 'name', 'b', 'c')])).status).toBe('pending')
    epoch = 'bg-2'
    const r = (await svc.list()).find((x) => x.status === 'pending')
    await svc.decide(r?.id ?? '', { approve: true, grant: true })
    expect(svc.grants()).toHaveLength(1)
    expect(svc.revokeGrant('flagship-architect', 'flagship_test')).toBe(true)
    expect(svc.grants()).toEqual([])
    // R2：勾选也不授权，也不会被已有授权跳过
    const r2 = await submit(svc, [op('w-2', 'limit', 200_000, 1)], 'R2')
    await svc.decide(r2.id, { approve: true, grant: true })
    expect(svc.grants()).toEqual([])
    expect((await submit(svc, [op('w-2', 'limit', 1, 2)], 'R2')).status).toBe('pending')
  })

  it('没有改动或未知工具直接报错', async () => {
    const svc = make()
    await expect(submit(svc, [])).rejects.toThrow(/没有任何改动/)
    await expect(svc.submit({ caller: 'x', callerLabel: 'x', tool: 'nope', level: 'R1', ops: [op('a', 'b', 1, 2)], reason: 'r' })).rejects.toThrow(/未知工具/)
  })

  it('请求事件只有「请求确认」会发系统通知', () => {
    const base = { seq: 1, ts: '', actor: 'flagship-architect', kind: 'agent_request' as const, ref: 'C-1' }
    expect(classifyEvent({ ...base, text: '请求确认 flagship_session_update（R1）：…' }, 'Alpha', new Set())).toMatchObject({ key: 'agent:C-1', ref: 'agent:C-1' })
    expect(classifyEvent({ ...base, text: '免确认执行 flagship_session_update（R1，沿用 C-1 的授权）' }, 'Alpha', new Set())).toBeUndefined()
  })
})

describe('sameJson', () => {
  it('按值比较，对象不看键顺序', () => {
    expect(sameJson({ a: 1, b: [1, 'x'] }, { b: [1, 'x'], a: 1 })).toBe(true)
    expect(sameJson(null, null)).toBe(true)
    expect(sameJson(null, 0)).toBe(false)
    expect(sameJson([1], [1, 2])).toBe(false)
  })
})

describe('flagship_session_update（R1 示范工具）', () => {
  let sessions: SessionConfig[]
  let calls: string[]
  const deps = (): SessionUpdateDeps => ({
    sessions: () => sessions,
    label: (role) => (role === 'w-2' ? 'W-2（W-M-1）' : role),
    validate: async (_role, patch: SessionPatch) => {
      if (patch.displayName === 'dup') throw new Error('显示名不合法：重复')
    },
    update: async (role, patch) => {
      calls.push(`update ${role} ${JSON.stringify(patch)}`)
      sessions = sessions.map((s) => (s.role === role ? { ...s, ...patch } as SessionConfig : s))
    },
    setDisabled: async (role, input) => {
      calls.push(`disable ${role} ${JSON.stringify(input)}`)
    },
    now: () => Date.parse('2026-12-01T10:00:00Z')
  })
  beforeEach(() => {
    calls = []
    sessions = [
      { role: 'architect', model: 'm', cwd: 'project', workerId: 0, displayName: 'Architect' },
      { role: 'w-2', kind: 'worker', model: 'm', cwd: 'worktree', workerId: 2, displayName: 'W-M-1', contextLimit: 200_000 }
    ] as SessionConfig[]
  })

  it('只生成真正变化的字段；值相同时报「没有任何改动」', async () => {
    const ops = await planSessionUpdate(deps(), 'w-2', { displayName: 'W-M-1', contextLimit: 300_000, disabled: true, until: '2026-12-02T01:00:00Z' })
    expect(ops.map((o) => `${o.fieldLabel}:${JSON.stringify(o.before)}→${JSON.stringify(o.after)}`)).toEqual([
      'context 上限:200000→300000',
      '禁用状态:"启用"→"禁用到 2026-12-02T01:00:00.000Z"'
    ])
    expect(ops[0].targetLabel).toBe('W-2（W-M-1）')
    await expect(planSessionUpdate(deps(), 'w-2', { displayName: 'W-M-1' })).rejects.toThrow(/没有任何改动/)
  })

  it('参数不合法直接拒绝（不进入确认）', async () => {
    await expect(planSessionUpdate(deps(), 'w-2', { displayName: 'dup' })).rejects.toThrow(/重复/)
    await expect(planSessionUpdate(deps(), 'architect', { disabled: true })).rejects.toThrow(/只有 worker/)
    await expect(planSessionUpdate(deps(), 'w-2', { disabled: true, until: '2020-01-01T00:00:00Z' })).rejects.toThrow(/未来/)
    await expect(planSessionUpdate(deps(), 'w-2', { until: '2027-01-01T00:00:00Z' })).rejects.toThrow(/disabled=true/)
    await expect(planSessionUpdate(deps(), 'w-9', { displayName: 'x' })).rejects.toThrow(/不属于本项目/)
  })

  it('执行器读写：显示名 / 上限走 update，禁用走 setDisabled；清除上限传 null', async () => {
    const h = sessionUpdateHandler(deps())
    const ops = await planSessionUpdate(deps(), 'w-2', { displayName: 'New', contextLimit: null, disabled: true })
    for (const o of ops) expect(await h.read(o)).toEqual(o.before)
    for (const o of ops) await h.write(o, o.after, 'flagship-architect')
    expect(calls).toEqual(['update w-2 {"displayName":"New"}', 'update w-2 {"contextLimit":null}', 'disable w-2 {"disabled":true}'])
    await h.write(ops[2], ops[2].before, 'flagship-architect')
    expect(calls.at(-1)).toBe('disable w-2 {"disabled":false}')
    expect(disabledValue({ ...sessions[1], disabled: { since: 'x', until: '2026-12-02T01:00:00.000Z' } })).toBe('禁用到 2026-12-02T01:00:00.000Z')
  })
})

describe('调用方校验（agentTools）', () => {
  const project = { slug: 'alpha', name: 'Alpha', sessions: [{ role: 'architect', model: 'm', cwd: 'project', workerId: 0, displayName: 'Architect' }, { role: 'w-2', kind: 'worker', model: 'm', cwd: 'worktree', workerId: 2, displayName: 'W-M-1' }] } as unknown as ProjectConfig
  const sessionNames = { architect: 'alpha-architect', 'w-2': 'alpha-worker-2', triage: 'alpha-triage' }

  it('非 architect 拒绝；跨项目拒绝；本项目 slug / 名字都可以', () => {
    expect(() => assertAgentWriter({ project, session: 'alpha-worker-2', sessionNames }, undefined)).toThrow(/仅 architect 可用/)
    expect(() => assertAgentWriter({ project, session: 'alpha-triage', sessionNames }, undefined)).toThrow(/仅 architect 可用/)
    expect(() => assertAgentWriter({ project, session: 'alpha-architect', sessionNames }, 'beta')).toThrow(/只能修改你所在的项目/)
    expect(() => assertAgentWriter({ project, session: 'alpha-architect', sessionNames }, 'alpha')).not.toThrow()
    expect(() => assertAgentWriter({ project, session: 'alpha-architect', sessionNames }, 'Alpha')).not.toThrow()
  })

  it('经 MCP 调用：非 architect 被拒、不进入确认；architect 得到待确认编号', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-tools-'))
    try {
      let sessions = project.sessions
      const deps: SessionUpdateDeps = {
        sessions: () => sessions,
        label: (r) => r,
        validate: async () => undefined,
        update: async (role, patch) => {
          sessions = sessions.map((s) => (s.role === role ? ({ ...s, ...patch } as SessionConfig) : s))
        },
        setDisabled: async () => undefined
      }
      const svc = new AgentControlService({
        dir,
        project: () => ({ slug: 'alpha', name: 'Alpha' }),
        handler: () => sessionUpdateHandler(deps),
        inject: () => undefined,
        timeline: async () => undefined,
        onChange: () => undefined,
        sessionEpoch: () => 'bg',
        setTimer: () => 0,
        clearTimer: () => undefined,
        log: () => undefined
      })
      const call = async (session: string, args: Record<string, unknown>) => {
        const server = new McpServer({ name: 't', version: '1' })
        registerAgentTools(server, { project, session, sessionNames, agentControl: svc, agentWrite: { session: deps } as unknown as AgentWriteDeps })
        const [a, b] = InMemoryTransport.createLinkedPair()
        await server.connect(a)
        const client = new Client({ name: 'c', version: '1' })
        await client.connect(b)
        const r = (await client.callTool({ name: 'flagship_session_update', arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
        await client.close()
        return r
      }
      const denied = await call('alpha-worker-2', { session: 'W-2', displayName: 'X', reason: 'r' })
      expect(denied.isError).toBe(true)
      expect(denied.content[0].text).toMatch(/仅 architect 可用/)
      const cross = await call('alpha-architect', { session: 'W-2', displayName: 'X', reason: 'r', project: 'beta' })
      expect(cross.content[0].text).toMatch(/只能修改你所在的项目/)
      expect(await svc.list()).toEqual([])
      const ok = await call('alpha-architect', { session: 'W-2', displayName: 'X', reason: '统一命名' })
      expect(ok.isError).toBeFalsy()
      expect(ok.content[0].text).toMatch(/^已提交 C-1（flagship_session_update，R1），等用户在界面确认/)
      expect((await svc.list())[0]).toMatchObject({ id: 'C-1', status: 'pending', callerLabel: 'W-0（Architect）', reason: '统一命名' })
      const done = await svc.decide('C-1', { approve: true })
      expect(done.status).toBe('approved')
      expect(sessions.find((s) => s.role === 'w-2')?.displayName).toBe('X')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
