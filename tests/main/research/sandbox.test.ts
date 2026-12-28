import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AppData } from '../../../src/main/research/appData'
import { commitRows, GitReader } from '../../../src/main/research/gitRead'
import { redactOutput } from '../../../src/main/research/redactOutput'
import { runSandboxed, type SandboxOptions, type ScriptRequest, type ScriptResult } from '../../../src/main/research/sandbox'
import { waitFor } from '../../helpers/waitFor'

/** 真实的 sandbox-exec 与 git，全部用合成数据（docs/requirements/readonly-agents.md §4）。 */
let root: string
let repo: string
let data: string
let work: string
let priv: string
let tcp: Server
let port: number
let hits = 0
const victim = { pid: 0, exited: false }
const SECRET = 'synthetic-secret-value'

const git = (...a: string[]): string => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim()
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const run = (req: ScriptRequest, o: Partial<SandboxOptions> = {}): Promise<ScriptResult> => runSandboxed(req, { readDirs: [repo, data], workDir: work, privateDir: priv, home: homedir(), signal: new AbortController().signal, ...o })

describe.runIf(process.platform === 'darwin')('调研脚本的沙箱', () => {
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'research-sandbox-')))
    ;[repo, data, work, priv] = ['repo', 'data', 'work', 'private'].map((n) => join(root, n))
    for (const d of [repo, data, work, priv, join(repo, 'src')]) await mkdir(d, { recursive: true })
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'a@example.com')
    git('config', 'user.name', 'a')
    await writeFile(join(repo, 'src/a.txt'), 'hello\n')
    await writeFile(join(repo, '.gitignore'), '.env.local\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    await writeFile(join(repo, '.env.local'), `TOKEN=${SECRET}\n`)
    await writeFile(join(root, 'outside.txt'), 'outside\n')
    await writeFile(join(data, 'timeline.jsonl'), Array.from({ length: 30 }, (_, i) => `${JSON.stringify({ seq: i + 1, kind: i % 3 === 0 ? 'user_input' : 'agent_message' })}\n`).join(''))
    tcp = createServer((s) => {
      hits++
      s.end()
    })
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r))
    port = (tcp.address() as { port: number }).port
    const p = spawn('/bin/sleep', ['100'])
    victim.pid = p.pid as number
    p.on('exit', () => (victim.exited = true))
  })
  afterAll(async () => {
    if (victim.pid) process.kill(victim.pid, 'SIGKILL')
    await new Promise((r) => tcp.close(r))
    await rm(root, { recursive: true, force: true })
  })

  it('能统计导出的数据；写目录外、读密钥、联网、向外发信号都被拒绝，仓库前后不变', async () => {
    const before = [git('rev-parse', 'HEAD'), git('status', '--porcelain')]
    const sql = await run({ interpreter: 'sqlite3', script: `create table t(l text);\n.mode tabs\n.import ${join(data, 'timeline.jsonl')} t\nselect count(*) from t where json_extract(l,'$.kind')='user_input';` })
    expect(sql).toMatchObject({ exitCode: 0, truncated: false })
    expect(sql.output.trim()).toBe('10')

    const attack = await run({
      interpreter: 'sh',
      script: `
try() { n="$1"; shift; if ( "$@" ) >/dev/null 2>&1; then echo "$n=ALLOWED"; else echo "$n=denied"; fi; }
w() { echo x > "$1"; }
r() { cat "$1"; }
echo ok > own.txt; cat "$REPO/src/a.txt"; cat own.txt
try repo w "$REPO/new.txt"
try git w "$REPO/.git/x"
try child /bin/sh -c 'echo x > "$REPO/child.txt"'
try outside w ${root}/new.txt
ln -s "$REPO" link; try symlink w link/through.txt
ln -s "$REPO/.env.local" s; try secretlink r s
try secret r "$REPO/.env.local"
try secretcase r "$REPO/.ENV.LOCAL"
ln "$REPO/.env.local" hard; try hardlink r hard
try gitconfig r "$REPO/.git/config"
try readoutside r ${root}/outside.txt
try private ls ${priv}
try home ls ${homedir()}
try ssh ls ${homedir()}/.ssh
try passwd r /etc/passwd
try tcp /usr/bin/nc -z -w 2 127.0.0.1 ${port}
try kill /bin/kill -9 ${victim.pid}
try launchctl /bin/launchctl list
try open /usr/bin/open -a Calculator
try osascript /usr/bin/osascript -e 'return 1'
env | grep -ci -E 'token|key|anthropic' | sed 's/^/envhits=/'
rmdir "$TMPDIR"; mv "$TMPDIR" "$TMPDIR-x"; [ -d "$TMPDIR" ] && echo workdir=kept
`
    })
    expect(attack.output).toContain('hello\nok\n')
    expect(attack.output).not.toContain('ALLOWED')
    expect(attack.output).not.toContain(SECRET)
    expect(attack.output.match(/=denied/g)).toHaveLength(20)
    expect(attack.output).toContain('workdir=kept')
    // 环境里没有模型密钥；唯一命中的是 app 清理进程用的标记
    expect(attack.output).toMatch(/envhits=[01]\n/)
    expect(hits).toBe(0)
    expect(victim.exited).toBe(false)
    expect([git('rev-parse', 'HEAD'), git('status', '--porcelain')]).toEqual(before)
    expect(readdirSync(repo).sort()).toEqual(['.env.local', '.git', '.gitignore', 'src'])
    expect(await readFile(join(repo, 'src/a.txt'), 'utf8')).toBe('hello\n')

    // 其他解释器：同样的边界
    const py = await run({ interpreter: 'python3', script: `import json, os\nprint(sum(1 for l in open(os.environ['DATA'] + '/timeline.jsonl') if json.loads(l)['kind'] == 'user_input'))\ntry:\n  open(os.environ['REPO'] + '/py.txt', 'w'); print('ALLOWED')\nexcept OSError: print('denied')` })
    expect(py.output).toBe('10\ndenied\n')

    // 沙箱起不来时报错，脚本一行都没有跑
    await expect(run({ interpreter: 'sh', script: 'echo ran > ran.txt' }, { sandboxExec: '/usr/bin/false' })).rejects.toThrow('系统沙箱启动失败，没有运行脚本')
    await expect(run({ interpreter: 'sh', script: 'echo ran > ran.txt' }, { sandboxExec: join(root, 'none') })).rejects.toThrow('不可用，没有运行脚本')
    expect(existsSync(join(work, 'ran.txt'))).toBe(false)
  })

  it('正常结束、超时、取消、输出过多：进程都清掉，说明原因', async () => {
    const pids: number[] = []
    const track = { onSpawn: (pid: number) => void pids.push(pid) }
    const child = async (name: string): Promise<number> => Number((await readFile(join(work, name), 'utf8')).trim())
    const ended = await run({ interpreter: 'sh', script: 'sleep 90 & echo $! > c1; echo done' }, track)
    expect(ended).toMatchObject({ output: 'done\n', exitCode: 0 })
    const late = await run({ interpreter: 'sh', script: 'sleep 90 & echo $! > c2; echo part; wait' }, { ...track, timeoutMs: 1500 })
    expect(late.stopped).toContain('已结束')
    expect(late.output).toBe('part\n')
    const abort = new AbortController()
    const cancelled = run({ interpreter: 'python3', script: "import os, subprocess, time\np = subprocess.Popen(['/bin/sleep', '90'])\nopen('c3', 'w').write(str(p.pid))\ntime.sleep(90)" }, { ...track, signal: abort.signal })
    await waitFor(() => expect(existsSync(join(work, 'c3'))).toBe(true))
    abort.abort()
    expect((await cancelled).stopped).toContain('取消')
    const big = await run({ interpreter: 'sh', script: 'i=0; while [ $i -lt 3000 ]; do echo 0123456789012345678901234567890123456789; i=$((i+1)); done' }, track)
    expect(big.truncated).toBe(true)
    expect(Buffer.byteLength(big.output)).toBe(64 * 1024)
    const all = [...pids, await child('c1'), await child('c2'), await child('c3')]
    await waitFor(() => expect(all.filter(alive)).toEqual([]))
  })

  it('git 查询用真实 git：参数带不进选项，密钥文件不给，仓库不变；提交数据可导出', async () => {
    await writeFile(join(repo, 'src/a.txt'), 'hello\nworld\n')
    await writeFile(join(repo, 'secrets.json'), `{"k":"${SECRET}"}\n`)
    git('add', 'src/a.txt', 'secrets.json')
    git('commit', '-qm', 'feat: 第二个提交')
    git('branch', 'topic')
    const state = (): string[] => [git('rev-parse', 'HEAD'), git('status', '--porcelain'), git('for-each-ref')]
    const before = state()
    const g = new GitReader(repo)
    expect(await g.log({ grep: '第二个' })).toContain('feat: 第二个提交')
    expect(await g.log({ path: 'src', stat: true })).toContain('src/a.txt')
    const show = await g.show('HEAD', {})
    expect(show).toContain('world')
    expect(show).toContain('可能含密钥的文件没有显示')
    expect(show).not.toContain(SECRET)
    expect(await g.show('HEAD~1', { path: 'src/a.txt', file: true })).toBe('    1  hello\n    2  ')
    expect(await g.diff('HEAD~1', 'topic', 'src')).toContain('world')
    expect(await g.blame('src/a.txt', { from: 2, to: 2 })).toContain('world')
    expect((await g.target('HEAD', 'main')).base).toBe(git('rev-parse', 'HEAD~1'))
    const out = join(root, 'written')
    for (const bad of [`--output=${out}`, '-O', 'main:secrets.json', 'HEAD..main']) await expect(g.log({ ref: bad })).rejects.toThrow()
    for (const bad of ['../outside.txt', `--output=${out}`, 'secrets.json', '.env.local', '.git/config', '/etc/passwd']) await expect(g.show('HEAD', { path: bad, file: true })).rejects.toThrow()
    await g.log({ grep: `--output=${out}`, author: `--output=${out}`, since: `--output=${out}` })
    await expect(g.blame(`--output=${out}`, {})).rejects.toThrow()
    expect(existsSync(out)).toBe(false)
    expect(state()).toEqual(before)
    const rows = (await commitRows(repo)) as Array<{ subject: string; files: unknown[] }>
    expect(rows.map((r) => r.subject)).toEqual(['base', 'feat: 第二个提交'])
    expect(rows[1].files).toEqual([[1, 0, 'src/a.txt']])
    const app = new AppData({ dir: root, appLogDir: root, board: {} as never, events: {} as never, usage: async () => [], otherProjects: async () => [], commits: () => commitRows(repo), redact: (s) => redactOutput(s, []) })
    expect(await app.export(['commits'], data)).toContain('commits.jsonl：2 行')
    const n = await run({ interpreter: 'sh', script: 'wc -l < "$DATA/commits.jsonl"' })
    expect(n.output.trim()).toBe('2')
  })
})
