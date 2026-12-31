import { readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createClaudeCli, type ExecFn } from '../../../src/main/session/claudeCli'
import { configureProfiles, resolveProfile, BUILTIN_PROFILES, type StartSpec } from '../../../src/main/session/modelProvider'
import { keepSecretsOffArgv, sessionSettingsDir } from '../../../src/main/session/settingsFile'

const KEY = 'fake-key-0123456789'
let dir: string
let settingsDir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'settings-file-'))
  settingsDir = sessionSettingsDir(dir)
  configureProfiles({ custom: { demo: { set: { ANTHROPIC_BASE_URL: 'http://192.0.2.1' }, clear: [], secretKeys: ['ANTHROPIC_AUTH_TOKEN'] } }, loadSecrets: () => ({ ANTHROPIC_AUTH_TOKEN: KEY }) })
})
afterEach(async () => {
  configureProfiles({ custom: {}, loadSecrets: () => ({}) })
  await rm(dir, { recursive: true, force: true })
})

const spec = (over: Partial<StartSpec> = {}): StartSpec => ({
  name: 'demo-worker-1', model: 'opus', cwd: '/repo', mcpConfigPath: '/tmp/mcp.json', promptFile: '/tmp/prompt.md',
  profile: resolveProfile('demo') as StartSpec['profile'], initialPrompt: 'go', ...over
})

const settingsArg = (args: readonly string[]): string => args[args.indexOf('--settings') + 1]

/** 记下每次启动的参数，和启动那一刻参数指向的文件内容 */
function recorder(code = 0): { exec: ExecFn; args: string[][]; files: string[] } {
  const args: string[][] = []
  const files: string[] = []
  const exec: ExecFn = async (_cmd, a) => {
    args.push(a)
    const v = a.includes('--settings') ? settingsArg(a) : '{'
    if (!v.startsWith('{')) files.push(readFileSync(v, 'utf8'))
    return { stdout: 'backgrounded · abc · demo-worker-1\n', stderr: code === 0 ? '' : 'boom', code }
  }
  return { exec, args, files }
}

describe('模型密钥不进进程命令行', () => {
  it('常驻会话新建和恢复：参数里只有文件路径，文件只有本用户可读、启动后保留', async () => {
    const r = recorder()
    const cli = createClaudeCli({ binary: '/bin/claude', exec: r.exec, settingsDir })
    await cli.start(spec())
    await cli.start(spec({ resumeSessionId: 'sid-1' }))
    expect(r.args.flat().filter((a) => a.includes(KEY))).toEqual([])
    const file = join(settingsDir, 'demo-worker-1.json')
    expect(r.args.map(settingsArg)).toEqual([file, file])
    for (const content of r.files) expect(JSON.parse(content).env.ANTHROPIC_AUTH_TOKEN).toBe(KEY)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it('换成没有密钥的 Provider 后再启动：照旧内联，旧文件删掉', async () => {
    const r = recorder()
    const cli = createClaudeCli({ binary: '/bin/claude', exec: r.exec, settingsDir })
    await cli.start(spec())
    await cli.start(spec({ profile: BUILTIN_PROFILES['claude-official'] }))
    expect(settingsArg(r.args[1]).startsWith('{')).toBe(true)
    expect(readdirSync(settingsDir)).toEqual([])
  })

  it('连接测试：参数里没有密钥，成功失败文件都删掉', async () => {
    for (const code of [0, 1]) {
      const r = recorder(code)
      const cli = createClaudeCli({ binary: '/bin/claude', exec: r.exec, settingsDir })
      const out = await cli.probe?.(resolveProfile('demo') as StartSpec['profile'])
      expect(r.args.flat().join(' ')).not.toContain(KEY)
      expect(r.files[0]).toContain(KEY)
      expect(out?.detail ?? '').not.toContain(KEY)
      expect(readdirSync(settingsDir)).toEqual([])
    }
  })

  it('启动失败的报错里没有密钥', async () => {
    const cli = createClaudeCli({ binary: '/bin/claude', exec: recorder(1).exec, settingsDir })
    await expect(cli.start(spec())).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining(KEY) }))
  })

  it('密钥里有需要转义的字符也认得出', () => {
    configureProfiles({ loadSecrets: () => ({ K: 'fake"key\\x' }) })
    const file = join(settingsDir, 'a.json')
    expect(keepSecretsOffArgv(['--settings', JSON.stringify({ env: { K: 'fake"key\\x' } })], file)).toEqual(['--settings', file])
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('密钥文件放在项目数据目录之外，归档包里不会有', () => {
    expect(sessionSettingsDir('/data').startsWith(join('/data', 'projects'))).toBe(false)
  })

  it('守护：传 --settings 的地方都经过 keepSecretsOffArgv', () => {
    const src = join(process.cwd(), 'src', 'main')
    const users = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && readFileSync(join(src, f), 'utf8').includes("'--settings'"))
      .sort()
    // 新增一处启动 claude 时：经过 keepSecretsOffArgv，再登记到这里
    expect(users).toEqual([
      'coordinator/prompt.ts', // coordinatorService 启动前处理
      'project/setupAssistant.ts',
      'session/oneShotClaude.ts', // 只读 agent 的禁读规则，没有 Provider
      'session/modelProvider.ts', // claudeCli 启动前处理
      'session/claudeCli.ts',
      'session/settingsFile.ts'
    ].sort())
  })
})
