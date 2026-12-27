import { execFile, spawn } from 'node:child_process'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'vite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { writeCliAccess } from '../../../src/main/external/access'
import { cliInstallState, installCli, uninstallCli } from '../../../src/main/external/cliInstall'
import { startMcpServer } from '../../../src/main/mcp/mcpServer'
import { EventLog } from '../../../src/main/store/eventLog'
import { ensureTimeline } from '../../../src/main/store/timeline/timelineMigration'
import { closeTimeline } from '../../../src/main/store/timeline/timelineStore'
import { ACCESS_FILE, type CliAccess, type SendRequest } from '../../../src/shared/externalMessages'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'
import { makeHarness, OUTSIDE, type Harness } from './harness'

/** `flagship` 命令行（D-117 §2）：真实子进程 → 真实本地接口 → 投递服务，覆盖每个退出码。 */

const ROOT = resolve(__dirname, '../../..')
let tmp: string
let cli: string
let port: number
let server: { close(): Promise<void> }
let h: Harness
let dataDir: string

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      s.close(() => done(typeof a === 'object' && a ? a.port : 0))
    })
  })

interface Run { code: number; stdout: string; stderr: string; ms: number }
function exec(file: string, args: string[], env: Record<string, string> = {}, stdin?: string | null, cwd = tmp): Promise<Run> {
  const t0 = Date.now()
  return new Promise((done) => {
    const p = execFile(file, args, { cwd, env: { PATH: '/usr/bin:/bin', HOME: tmp, FLAGSHIP_APP_DATA_DIR: join(tmp, 'appdata'), FLAGSHIP_CLI_CHANNEL: 'dev', ...env } }, (err, stdout, stderr) =>
      done({ code: err ? Number(err.code ?? -1) : 0, stdout, stderr, ms: Date.now() - t0 })
    )
    if (stdin !== null) p.stdin?.end(stdin ?? '')
  })
}
const flagship = (args: string[], env?: Record<string, string>, stdin?: string | null): Promise<Run> => exec(process.execPath, [cli, ...args], env, stdin)
const send = (...extra: string[]): Promise<Run> => flagship(['send', '--project', 'demo', '--to', 'W-H-1', '--from', 'plan-monitor', '--message', '请稍等', ...extra])

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'flagship-cli-'))
  dataDir = join(tmp, 'appdata', 'Flagship-dev')
  await mkdir(dataDir, { recursive: true })
  // 与 electron-vite 的主进程构建一样打成 cjs，再用 node 执行（真实 app 里由 Electron 自带的运行时执行）
  await build({ configFile: false, logLevel: 'error', ssr: { noExternal: true }, build: { ssr: join(ROOT, 'src/main/cli.ts'), outDir: join(tmp, 'out'), rollupOptions: { output: { format: 'cjs', entryFileNames: 'cli.cjs' } } } })
  cli = join(tmp, 'out', 'cli.cjs')
  h = await makeHarness({ realTimers: true })
  port = await freePort()
  const token = await writeCliAccess(dataDir, port)
  server = await startMcpServer({
    port,
    resolve: () => undefined,
    external: {
      token,
      // 子进程的真实进程号不在测试的假进程表里：当作外部调用方登记进去
      send: async (b) => {
        const r = b as SendRequest
        if (!h.parents.has(r.callerPid)) h.parents.set(r.callerPid, 1)
        return h.svc.send(r)
      },
      sessions: async () => h.svc.sessions(OUTSIDE)
    }
  })
}, REAL_PROCESS_TIMEOUT_MS)

afterAll(async () => {
  await server.close()
  await h.close()
  await rm(tmp, { recursive: true, force: true })
})

describe('退出码', () => {
  it('5 → 允许 → 0 → 6：新来源、放行、太频繁；JSON 与普通输出', async () => {
    const first = await send('--json', '--expires', '1s')
    expect(first.code).toBe(5)
    expect(JSON.parse(first.stdout)).toMatchObject({ code: 5, status: 'source_pending', project: 'demo', session: 'W-H-1' })
    await h.svc.decide('plan-monitor', true)
    await h.svc.whenIdle()
    const before = h.writes.length
    const ok = await send()
    expect(ok).toMatchObject({ code: 0, stderr: '' })
    expect(ok.stdout).toContain('已写入会话（demo / W-H-1）')
    expect(h.writes.length).toBe(before + 1)
    let last = ok
    for (let i = 0; i < 3 && last.code === 0; i++) last = await send()
    expect(last.code).toBe(6)
  })

  it('2 参数错误：未知命令 / 未知参数 / 缺值 / 缺必填 / 时长不合法 / 重复；服务端判断的也是 2', async () => {
    const cases = [[], ['publish'], ['send', '--bogus', '1'], ['send', '--from'], ['send', '--pid', '1', '--message', 'x'], ['send', '--pid', 'abc', '--from', 'm', '--message', 'x'], ['send', '--pid', '1', '--from', 'm', '--message', 'x', '--expires', '5'], ['send', '--from', 'a', '--from', 'b']]
    const rs = await Promise.all(cases.map((a) => flagship(a)))
    expect(rs.map((r) => r.code)).toEqual(cases.map(() => 2))
    expect((await flagship(['send', '--from', 'm', '--message', 'x'])).code).toBe(2)
  })

  it('3 找不到会话', async () => {
    expect((await flagship(['send', '--pid', '424242', '--from', 'plan-monitor', '--message', 'x'])).code).toBe(3)
  })

  it('7 会话休眠', async () => {
    h.setStatus('demo-reviewer', 'dormant', null)
    expect((await flagship(['send', '--project', 'demo', '--to', 'reviewer', '--from', 'plan-monitor', '--message', 'x'])).code).toBe(7)
    h.setStatus('demo-reviewer', 'idle')
  })

  it('4 没在运行：没有凭证文件、端口没人监听、凭证不对，都很快返回', async () => {
    const none = await flagship(['sessions'], { FLAGSHIP_APP_DATA_DIR: join(tmp, 'nothing') })
    const access = async (name: string, a: CliAccess): Promise<Run> => {
      await mkdir(join(tmp, name, 'Flagship-dev'), { recursive: true })
      await writeFile(join(tmp, name, 'Flagship-dev', ACCESS_FILE), JSON.stringify(a))
      return flagship(['sessions', '--json'], { FLAGSHIP_APP_DATA_DIR: join(tmp, name) })
    }
    const dead = await access('dead', { port: await freePort(), token: 'x' })
    const badToken = await access('bad', { port, token: 'f'.repeat(64) })
    for (const r of [none, dead, badToken]) {
      expect(r.code).toBe(4)
      expect(r.ms).toBeLessThan(5000)
    }
    expect(JSON.parse(badToken.stdout)).toMatchObject({ code: 4, status: 'not_running' })
  })

  it('app 不答复时，5 秒内以 4 结束', async () => {
    const silent = createServer(() => undefined)
    const p = await freePort()
    await new Promise<void>((done) => silent.listen(p, '127.0.0.1', done))
    await mkdir(join(tmp, 'silent', 'Flagship-dev'), { recursive: true })
    await writeFile(join(tmp, 'silent', 'Flagship-dev', ACCESS_FILE), JSON.stringify({ port: p, token: 'x' }))
    const r = await flagship(['sessions'], { FLAGSHIP_APP_DATA_DIR: join(tmp, 'silent') })
    silent.close()
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('没有及时答复')
  })

  it('正式版与开发版各读各的数据目录', async () => {
    expect((await flagship(['sessions'], { FLAGSHIP_CLI_CHANNEL: 'prod' })).code).toBe(4)
    expect((await flagship(['sessions'])).code).toBe(0)
  })
})

it('--message - 从标准输入读；--help 返回 0；sessions 的两种输出', async () => {
  const n = h.writes.length
  const r = await flagship(['send', '--project', 'demo', '--to', 'reviewer', '--from=plan-monitor', '--message', '-', '--json'], {}, '来自管道\n')
  expect(JSON.parse(r.stdout)).toMatchObject({ code: 0, status: 'delivered' })
  expect(h.writes[n].text).toContain('：来自管道\x1b[201~\r')
  expect(await flagship(['--help'])).toMatchObject({ code: 0 })
  const list = JSON.parse((await flagship(['sessions', '--json'])).stdout) as unknown[]
  expect(list[0]).toEqual({ project: 'demo', projectName: 'Demo 项目', name: 'W-H-1', id: 'W-1', role: 'worker-1', status: 'busy', pid: 100 })
  expect((await flagship(['sessions'])).stdout).toContain('demo\tW-H-1\tbusy\t100')
})

describe('export：消息数据库写回原来的文件格式（TK-559）', () => {
  it('app 在运行时拒绝；--out 只写一份；不带 --out 改回旧格式；参数错误与没有数据库的项目', async () => {
    const env = { FLAGSHIP_APP_DATA_DIR: join(tmp, 'export') }
    const dir = join(tmp, 'export', 'Flagship-dev', 'projects', 'demo')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'project.json'), '{}')
    const line = '{"seq":1,"ts":"t","actor":"user","kind":"user_input","text":"消息"}\n'
    await writeFile(join(dir, 'events.jsonl'), line)
    await ensureTimeline(dir)
    closeTimeline(dir)

    expect((await flagship(['export'], env)).code).toBe(2)
    expect((await flagship(['export', '--project', 'none'], env)).code).toBe(2)
    await writeFile(join(tmp, 'export', 'Flagship-dev', ACCESS_FILE), JSON.stringify({ port, token: 'x' }))
    const busy = await flagship(['export', '--project', 'demo'], env)
    expect(busy).toMatchObject({ code: 8 })
    expect(busy.stderr).toContain('正在运行')
    await rm(join(tmp, 'export', 'Flagship-dev', ACCESS_FILE))

    const out = join(tmp, 'exported')
    expect(await flagship(['export', '--project', 'demo', '--out', out], env)).toMatchObject({ code: 0, stderr: '' })
    expect(await readFile(join(out, 'events.jsonl'), 'utf8')).toBe(line)
    expect((await stat(join(dir, 'timeline.db'))).size).toBeGreaterThan(0)
    expect((await flagship(['export', '--project', 'demo', '--out', out], env)).code).toBe(2)

    expect((await flagship(['export', '--project', 'demo', '--json'], env)).code).toBe(0)
    expect(await readFile(join(dir, 'events.jsonl'), 'utf8')).toBe(line)
    await expect(stat(join(dir, 'timeline.db'))).rejects.toThrow()
    expect((await flagship(['export', '--project', 'demo'], env)).code).toBe(8)
  })
})

describe('本地接口', () => {
  const post = (path: string, auth?: string): Promise<Response> => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { ...(auth ? { Authorization: auth } : {}) }, body: '{}' })
  it('凭证文件权限 600；凭证缺失 / 错误 / 未开放的路径一律 401', async () => {
    expect((await stat(join(dataDir, ACCESS_FILE))).mode & 0o777).toBe(0o600)
    const { token } = JSON.parse(await readFile(join(dataDir, ACCESS_FILE), 'utf8')) as CliAccess
    expect((await post('/external/send')).status).toBe(401)
    expect((await post('/external/send', 'Bearer nope')).status).toBe(401)
    expect((await post('/external/tasks', `Bearer ${token}`)).status).toBe(401)
    expect((await post('/mcp/demo/demo-worker-1', `Bearer ${token}`)).status).toBe(401)
    expect((await post('/external/sessions', `Bearer ${token}`)).status).toBe(200)
  })
})

describe('启动脚本 resources/bin/flagship', () => {
  let app: string
  beforeEach(async () => {
    app = join(tmp, 'Fake App.app', 'Contents')
    await mkdir(join(app, 'MacOS'), { recursive: true })
    await mkdir(join(app, 'Resources', 'bin'), { recursive: true })
    await copyFile(join(ROOT, 'resources/bin/flagship'), join(app, 'Resources/bin/flagship'))
    await writeFile(join(app, 'Resources/app.asar'), '')
    await writeFile(join(app, 'MacOS/Fake App'), '#!/bin/bash\necho "$ELECTRON_RUN_AS_NODE|$FLAGSHIP_CLI_CHANNEL|${NODE_OPTIONS-未设}|$#|$3"\ncase "$1" in *app.asar/out/main/cli.js) exit 7;; esac\n')
    await chmod(join(app, 'MacOS/Fake App'), 0o755)
  })

  it('经多级（含相对）符号链接、任意目录调用，都找到 app 自带的运行时；参数与退出码原样传递', async () => {
    const link = join(tmp, 'links')
    await rm(link, { recursive: true, force: true })
    await mkdir(link)
    await symlink(join(app, 'Resources/bin/flagship'), join(link, 'one'))
    await symlink('one', join(link, 'flagship'))
    const r = await exec(join(link, 'flagship'), ['send', '两个 词'], { NODE_OPTIONS: '--bad' }, '', '/')
    expect(r).toMatchObject({ code: 7, stdout: '1|prod|未设|3|两个 词\n' })
  })

  it('找不到运行时返回 4', async () => {
    await rm(join(app, 'MacOS'), { recursive: true })
    expect((await exec(join(app, 'Resources/bin/flagship'), [])).code).toBe(4)
  })
})

describe('安装 / 移除命令行工具', () => {
  const opts = (home: string, extra: Partial<Parameters<typeof installCli>[0]> = {}): Parameters<typeof installCli>[0] => ({ home, cliPath: '/repo/Demo.app/bin/flagship', pathEnv: '/usr/bin', ...extra })
  let home: string
  let link: string
  beforeEach(async () => {
    home = await mkdtemp(join(tmp, 'home-'))
    link = join(home, '.local/bin/flagship')
  })

  it('建链接、重复安装不报错、移除', async () => {
    expect(await installCli(opts(home))).toMatchObject({ state: 'installed', inPath: false })
    expect(await readlink(link)).toBe('/repo/Demo.app/bin/flagship')
    expect((await installCli(opts(home, { pathEnv: `/usr/bin:${join(home, '.local/bin')}` }))).inPath).toBe(true)
    expect((await uninstallCli(opts(home))).state).toBe('absent')
    await expect(lstat(link)).rejects.toThrow()
  })

  it('那里已有普通文件或别人的链接：安装与移除都拒绝，内容不变', async () => {
    await mkdir(join(home, '.local/bin'), { recursive: true })
    await writeFile(link, '用户自己的脚本')
    await expect(installCli(opts(home))).rejects.toThrow('没有覆盖')
    await expect(uninstallCli(opts(home))).rejects.toThrow('没有删除')
    expect(await readFile(link, 'utf8')).toBe('用户自己的脚本')
    await rm(link)
    await symlink('/elsewhere/flagship', link)
    expect((await cliInstallState(opts(home))).state).toBe('conflict')
    await expect(installCli(opts(home))).rejects.toThrow('没有覆盖')
    expect(await readlink(link)).toBe('/elsewhere/flagship')
  })

  it('app 换了位置：认出自己上次建的链接并重建', async () => {
    await installCli(opts(home, { cliPath: '/old/flagship' }))
    expect((await installCli(opts(home, { previousTarget: '/old/flagship' }))).state).toBe('installed')
    expect(await readlink(link)).toBe('/repo/Demo.app/bin/flagship')
  })
})

describe('flagship events', () => {
  const root = (): string => join(tmp, 'events-appdata')
  const env = (): Record<string, string> => ({ FLAGSHIP_APP_DATA_DIR: root() })
  const dir = (): string => join(root(), 'Flagship-dev', 'projects', 'demo')
  const add = (text: string): Promise<unknown> => new EventLog(dir()).append({ actor: 'user', kind: 'user_input', text })
  const texts = (stdout: string): string[] => stdout.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { project: string; text: string }).text)

  it('每行一个事件；迁移后的项目不混入运行时警告；参数错误退出 2', async () => {
    await add('一')
    await writeFile(join(dir(), 'project.json'), '{}')
    await ensureTimeline(dir())
    closeTimeline(dir())
    const r = await flagship(['events', '--project', 'demo'], env())
    expect(r).toMatchObject({ code: 0, stderr: '' })
    expect(texts(r.stdout)).toEqual(['一'])
    expect((await flagship(['events', '--project', 'nope'], env())).code).toBe(2)
    expect((await flagship(['events', '--since', '昨天'], env())).code).toBe(2)
  })

  it('--follow 持续输出新事件，不回放历史', async () => {
    const p = spawn(process.execPath, [cli, 'events', '--follow'], { env: { PATH: '/usr/bin:/bin', HOME: tmp, FLAGSHIP_CLI_CHANNEL: 'dev', ...env() } })
    let out = ''
    let err = ''
    p.stdout.on('data', (c: Buffer) => (out += c.toString()))
    p.stderr.on('data', (c: Buffer) => (err += c.toString()))
    try {
      // 不知道它什么时候读完起点：一直写新的，直到收到一条
      let n = 0
      await waitFor(async () => {
        await add(`新 ${++n}`)
        await new Promise((r) => setTimeout(r, 200))
        expect(out).toContain('\n')
      })
      await add('最后一条')
      await waitFor(() => expect(out).toContain('最后一条'))
      expect(texts(out)).not.toContain('一')
      expect(new Set(texts(out)).size).toBe(texts(out).length)
      expect(err).toBe('')
    } finally {
      p.kill()
      closeTimeline(dir())
    }
  })
})
