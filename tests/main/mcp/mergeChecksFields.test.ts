import { describe, expect, it } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { registerAgentTools } from '../../../src/main/mcp/agentTools'
import { registerSetupTools } from '../../../src/main/mcp/setupTools'
import { GitReader } from '../../../src/main/research/gitRead'
import { normalizeMergeChecks, type MergeChecks } from '../../../src/shared/mergeChecks'
import { applyDraftOp, emptyDraft, type SetupDraft } from '../../../src/shared/setupDraft'
import type { ProjectConfig } from '../../../src/shared/types'

/** 合并检查的字段只有一份定义（docs/requirements/domain-models.md 模型 7）：两个工具接受的字段和类型一致。 */

/** 每个字段都填上；类型里加了字段而这里没填，类型检查会失败 */
type Full<T> = T extends readonly (infer U)[] ? Full<U>[] : T extends object ? { [K in keyof Required<T>]: Full<Required<T>[K]> } : T
const ALL: Full<MergeChecks> = {
  commands: ['yarn lint'],
  tiers: [{ name: 'docs', when: ['docs/**'], commands: ['yarn lint'] }],
  full: { commands: [{ run: 'yarn test', retry: 'yarn test {files}' }], nightly: true, nightlyAt: '21:30', autoRelease: true },
  verify: { enabled: true, required: ['yarn lint'], groups: [{ name: '单元测试', files: ['tests/**'], run: 'yarn test {files}' }], reference: 'yarn names', slot: 'plan' },
  notes: '说明',
  quick: { commands: ['yarn lint'], testCommand: 'yarn test {files}', testFiles: ['tests/**'] }
}

interface Schema {
  type?: string | string[]
  properties?: Record<string, Schema>
  items?: Schema
  anyOf?: Schema[]
  description?: string
}
/** 字段路径，如 full.commands[].retry */
const paths = (s: Schema, at = ''): string[] => {
  const node = s.anyOf?.find((x) => x.properties) ?? s
  if (node.items) return paths(node.items, `${at}[]`)
  return Object.entries(node.properties ?? {}).flatMap(([k, v]) => [`${at}.${k}`, ...paths(v, `${at}.${k}`)])
}
const pathsOf = (v: unknown, at = ''): string[] => {
  if (Array.isArray(v)) return pathsOf(v[0], `${at}[]`)
  return typeof v === 'object' && v !== null ? Object.entries(v).flatMap(([k, x]) => [`${at}.${k}`, ...pathsOf(x, `${at}.${k}`)]) : []
}

async function connect(server: McpServer): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'c', version: '1' })
  await client.connect(b)
  return client
}
const schemaOf = async (c: Client, tool: string): Promise<Schema> => {
  const t = (await c.listTools()).tools.find((x) => x.name === tool)
  return (t?.inputSchema as Schema).properties?.['mergeChecks'] as Schema
}

const project: ProjectConfig = { slug: 'alpha', name: 'Alpha', repoPath: '/repo', mainBranch: 'develop', goal: '', worktreeRoot: '/w', sessions: [] }
const agentTools = (): Promise<Client> => {
  const s = new McpServer({ name: 't', version: '1' })
  registerAgentTools(s, { project, session: 'alpha-architect', sessionNames: { architect: 'alpha-architect' } })
  return connect(s)
}
const setupTools = async (): Promise<{ client: Client; draft: () => SetupDraft }> => {
  let draft = emptyDraft()
  const s = new McpServer({ name: 't', version: '1' })
  registerSetupTools(s, { id: 'setup-1', get: () => draft, apply: async (op) => (draft = applyDraftOp(draft, op)), git: () => new GitReader('/repo'), create: async () => ({ ok: true }) })
  return { client: await connect(s), draft: () => draft }
}

describe('合并检查的字段', () => {
  it('校验认得每个字段', () => {
    expect(normalizeMergeChecks(ALL)).toEqual(ALL)
  })

  it('两个工具接受的字段和 MergeChecks 一致，每个字段都有说明', async () => {
    const want = pathsOf(ALL).sort()
    const agent = await agentTools()
    for (const s of [await schemaOf(agent, 'flagship_project_update'), await schemaOf(agent, 'flagship_project_create'), await schemaOf((await setupTools()).client, 'setup_settings')]) {
      expect(paths(s).sort()).toEqual(want)
      const text = JSON.stringify(s)
      expect(text).toContain('"description"')
      expect(text).toContain('每晚通过后自动发布')
    }
  })

  it('建项目助手能设置「每晚通过后自动发布」', async () => {
    const { client, draft } = await setupTools()
    const r = (await client.callTool({ name: 'setup_settings', arguments: { mergeChecks: ALL, mergeChecksSummary: '合并前跑 lint。' } })) as { isError?: boolean; content: { text: string }[] }
    expect(r.content[0].text).toContain('已更新预览')
    expect(draft().settings.mergeChecks?.full?.autoRelease).toBe(true)
  })
})
