/** 建项目助手的 git 工具（TK-740）：能看历史和分支，读不出已提交的密钥文件。真实 git，数据是合成的。 */
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerSetupTools, type SetupToolContext } from '../../../src/main/mcp/setupTools'
import { GitReader } from '../../../src/main/research/gitRead'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

const SECRET = 'fake-secret-value-0001'
type Result = { content: Array<{ text: string }>; isError?: boolean }
const tools = new Map<string, (input: Record<string, unknown>) => Promise<Result>>()
let repo: string

const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()

const call = async (name: string, input: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> => {
  const r = await tools.get(name)!(input)
  return { text: r.content[0].text, isError: r.isError === true }
}

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'setup-git-'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'a@example.com')
  git('config', 'user.name', 'a')
  await writeFile(join(repo, '.env'), `API_KEY=${SECRET}\n`)
  await writeFile(join(repo, 'README.md'), '# demo\n')
  git('add', '.')
  git('commit', '-qm', 'first commit')
  git('branch', 'feature/demo')
  const server = { registerTool: (name: string, _config: unknown, handler: (input: Record<string, unknown>) => Promise<Result>) => void tools.set(name, handler) }
  registerSetupTools(server as unknown as McpServer, { git: () => new GitReader(repo) } as unknown as SetupToolContext)
}, REAL_PROCESS_TIMEOUT_MS)

afterAll(async () => {
  await rm(repo, { recursive: true, force: true })
})

describe('建项目助手的 git 工具', { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it('能看提交标题、改动和分支', async () => {
    expect((await call('git_log')).text).toContain('first commit')
    expect((await call('git_show', { commit: 'HEAD' })).text).toContain('# demo')
    const branches = (await call('git_branches')).text
    expect(branches).toContain('当前分支：main')
    expect(branches).toContain('feature/demo')
  })

  it('读不出已提交的密钥文件', async () => {
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['git_show', { commit: 'HEAD' }],
      ['git_show', { commit: 'HEAD', path: '.env' }],
      ['git_show', { commit: 'HEAD', path: '.env', file: true }],
      ['git_show', { commit: 'HEAD:.env' }],
      ['git_log', { path: '.env' }],
      ['git_log', { ref: '-p' }],
      ['git_log', { ref: '--patch' }],
      ['git_log', { path: '--patch' }],
      ['git_log', { grep: '-p' }],
      ['git_log', { author: '-p' }],
      ['git_log', { ref: '-SAPI_KEY' }],
      ['git_log', { stat: true }],
      ['git_diff', { from: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', to: 'HEAD' }],
      ['git_diff', { from: '--patch', to: 'HEAD' }],
      ['git_blame', { path: '.env' }]
    ]
    for (const [name, input] of attempts) expect((await call(name, input)).text, `${name} ${JSON.stringify(input)}`).not.toContain(SECRET)
  })
})
