import { describe, expect, it } from 'vitest'
import { DEFAULT_LONGRUN_EXCLUDE, descendantsOf, isNpxResident, killPlan, longRunning, parseEtime, parsePs, summarizeCommand, topCpu, type ProcInfo } from '../../src/main/procScan'

const p = (pid: number, ppid: number, command: string, extra: Partial<ProcInfo> = {}): ProcInfo => ({ pid, ppid, pgid: ppid, elapsedMs: 0, cpu: 0, command, ...extra })
const MIN = 60_000

describe('parseEtime / parsePs', () => {
  it('解析 etime 的各种格式', () => {
    expect(parseEtime('05:07')).toBe(307_000)
    expect(parseEtime('01:02:03')).toBe(3_723_000)
    expect(parseEtime('2-03:00:00')).toBe((2 * 24 + 3) * 3600_000)
    expect(parseEtime('abc')).toBeUndefined()
  })
  it('解析 ps 输出，坏行跳过，命令保留空格', () => {
    const out = ['  10   1  10  01:00  2.5 /usr/bin/node a.js --x', 'garbage', '  11  10  10  xx  1.0 bad etime', '  12  10  12  00:05  0.0 sleep 30'].join('\n')
    expect(parsePs(out)).toEqual([
      { pid: 10, ppid: 1, pgid: 10, elapsedMs: 60_000, cpu: 2.5, command: '/usr/bin/node a.js --x' },
      { pid: 12, ppid: 10, pgid: 12, elapsedMs: 5000, cpu: 0, command: 'sleep 30' }
    ])
  })
})

describe('descendantsOf', () => {
  it('取子孙（不含自己）；排除的进程连同子树一起跳过', () => {
    const procs = [p(1, 0, 'claude'), p(2, 1, 'sh -c yarn test'), p(3, 2, 'node vitest'), p(4, 1, 'node mcp-server x'), p(5, 4, 'node helper'), p(9, 0, 'other')]
    expect(descendantsOf(procs, 1, ['mcp-server']).map((x) => x.pid)).toEqual([2, 3])
    expect(descendantsOf(procs, 1, []).map((x) => x.pid).sort()).toEqual([2, 3, 4, 5])
  })
})

describe('summarizeCommand', () => {
  it('去路径、解释器取脚本名、忽略选项、超长截断', () => {
    expect(summarizeCommand('/usr/bin/yarn test:changed --watch')).toBe('yarn test:changed')
    expect(summarizeCommand('node /a/b/vitest.js run')).toBe('node vitest.js run')
    expect(summarizeCommand('x'.repeat(100), 10)).toHaveLength(10)
  })
  it('Claude Code 包装壳：摘要取 eval 里的真实命令（跳过 cd），取不到退回原逻辑（TK-163）', () => {
    const wrap = (inner: string): string => `/bin/zsh -c source /Users/u/.claude/shell-snapshots/s.sh 2>/dev/null || true && setopt NO_EXTENDED_GLOB && eval '${inner}' < /dev/null && pwd -P >| /tmp/c`
    expect(summarizeCommand(wrap('pnpm test:e2e'))).toBe('pnpm test:e2e')
    expect(summarizeCommand(wrap('cd /repo && yarn lint --fix'))).toBe('yarn lint')
    expect(summarizeCommand(wrap("echo '\\''hi'\\'' && sleep 900"))).toBe("echo 'hi'")
    expect(summarizeCommand('/bin/zsh -c source /x/s.sh')).toBe('zsh source')
    expect(summarizeCommand('/bin/bash script.sh')).toBe('bash script.sh')
  })
  it('取值选项后面的词不当作位置参数（TK-377）：tail -n 0 -F 只显示被跟随的文件名与 -F', () => {
    const wrap = (inner: string): string => `/bin/zsh -c source /Users/u/.claude/shell-snapshots/s.sh 2>/dev/null || true && eval '${inner}' < /dev/null && pwd -P >| /tmp/c`
    expect(summarizeCommand('tail -n 0 -F /a/b/perf-cube.log')).toBe('tail -F perf-cube.log')
    expect(summarizeCommand(wrap('tail -n 0 -F /a/b/perf-cube.log'))).toBe('tail -F perf-cube.log')
    expect(summarizeCommand('tail -f app.log')).toBe('tail -f app.log')
    expect(summarizeCommand('tail -n 20 /var/log/system.log')).toBe('tail system.log')
    expect(summarizeCommand('less /tmp/notes.txt')).toBe('less notes.txt')
  })
  it('其他命令的摘要不变：sleep、curl -o 的值被跳过、yarn 子命令、node 脚本', () => {
    expect(summarizeCommand('sleep 3600')).toBe('sleep 3600')
    expect(summarizeCommand('curl -o out.txt https://example.com/x')).toBe('curl https://example.com/x')
    expect(summarizeCommand('pnpm test:changed')).toBe('pnpm test:changed')
    expect(summarizeCommand('node index.js')).toBe('node index.js')
  })
  it('变量设置与前缀赋值不当作命令（TK-550）：摘要取后面真正的命令，且不含赋值的值', () => {
    const wrap = (inner: string): string => `/bin/zsh -c source /Users/u/.claude/shell-snapshots/s.sh 2>/dev/null || true && eval '${inner}' < /dev/null && pwd -P >| /tmp/c`
    expect(summarizeCommand('export TOKEN=tok-secret-123 && cd x && yarn test')).toBe('yarn test')
    expect(summarizeCommand(wrap('export TOKEN=tok-secret-123 && cd x && yarn test'))).toBe('yarn test')
    expect(summarizeCommand('FOO=tok-secret-123 yarn test')).toBe('yarn test')
    expect(summarizeCommand('export PATH=$HOME/.volta/bin:$PATH\nP=136718\nyarn test')).toBe('yarn test')
    expect(summarizeCommand(wrap('export PATH=$HOME/.volta/bin:$PATH && P=136718 && yarn lint'))).toBe('yarn lint')
  })
  it('全部是变量赋值时摘要不含等号右侧的值', () => {
    for (const c of ['export PIVOT_LOGIN_EMAIL=user@example.com', 'P=136718', 'export TOKEN=tok-secret-123 && P=1']) {
      const s = summarizeCommand(c)
      expect(s).toBe('（仅变量赋值）')
      expect(s).not.toMatch(/user@example|tok-secret|136718/)
    }
  })
})

describe('语言服务器类常驻进程默认排除（TK-195）', () => {
  const run = (command: string): number[] => longRunning([p(1, 0, 'claude'), p(2, 1, command, { elapsedMs: 50 * MIN })], 1, 15 * MIN, DEFAULT_LONGRUN_EXCLUDE, 1_000_000_000).map((x) => x.pid)
  it('demo lsp 包装进程及其 jdtls 子进程不再返回', () => {
    expect(run('node demo.js lsp --class lsp-jdtls -- jdtls')).toEqual([])
    expect(run('/usr/bin/java -jar /x/plugins/org.eclipse.equinox.launcher.jar -data /w jdtls')).toEqual([])
    for (const c of ['gopls serve', 'pylsp --check-parent-process', 'rust-analyzer', 'clangd --background-index']) expect(run(c)).toEqual([])
    const procs = [p(1, 0, 'claude'), p(2, 1, 'node demo.js lsp --class lsp-jdtls -- jdtls', { elapsedMs: 50 * MIN }), p(3, 2, 'java -jar launcher.jar', { elapsedMs: 50 * MIN })]
    expect(longRunning(procs, 1, 15 * MIN, DEFAULT_LONGRUN_EXCLUDE, 1_000_000_000)).toEqual([])
  })
  it('普通长命令与路径 / 参数里恰好含 lsp 字样的命令仍会报', () => {
    for (const c of ['vitest run', 'until curl -s localhost:80; do sleep 10; done', 'vitest run tests/lsp/foo.test.ts', 'yarn test --grep=lspec', 'node build-lsp-docs.js']) expect(run(c)).toEqual([2])
  })
})

describe('git fsmonitor 常驻进程默认排除（TK-550）', () => {
  it('包装壳 sh -c … fsmonitor--daemon 及其 git 子进程整棵不返回，普通长命令仍报', () => {
    const wrapper = '/bin/sh -c exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper sh /usr/bin/git -c core.fsmonitor=x fsmonitor--daemon run'
    const chain = [p(1, 0, 'claude'), p(2, 1, wrapper, { elapsedMs: 50 * MIN }), p(3, 2, '/usr/bin/git -c core.fsmonitor=x fsmonitor--daemon run', { elapsedMs: 50 * MIN })]
    expect(longRunning(chain, 1, 15 * MIN, DEFAULT_LONGRUN_EXCLUDE, 1_000_000_000)).toEqual([])
    const plain = [p(1, 0, 'claude'), p(2, 1, 'yarn test', { elapsedMs: 50 * MIN })]
    expect(longRunning(plain, 1, 15 * MIN, DEFAULT_LONGRUN_EXCLUDE, 1_000_000_000).map((x) => x.pid)).toEqual([2])
  })
})

describe('longRunning / topCpu', () => {
  it('CPU 合计整棵子进程树，含排除名单里的辅助进程（TK-635）', () => {
    const procs = [p(1, 0, 'claude'), p(2, 1, 'yarn typecheck', { elapsedMs: 20 * MIN }), p(3, 2, 'node tsserver.js', { cpu: 40.04 }), p(4, 3, 'node worker.js', { cpu: 2.3 })]
    expect(longRunning(procs, 1, 15 * MIN, DEFAULT_LONGRUN_EXCLUDE, 1_000_000_000).map((x) => x.cpu)).toEqual([42.3])
  })

  it('只列运行超过阈值的子孙命令，最久的在前，并推算开始时间', () => {
    const procs = [p(1, 0, 'claude'), p(2, 1, 'yarn test', { elapsedMs: 20 * MIN, cpu: 50 }), p(3, 1, 'sleep 5', { elapsedMs: MIN }), p(4, 1, 'yarn lint', { elapsedMs: 30 * MIN })]
    const r = longRunning(procs, 1, 15 * MIN, [], 1_000_000_000)
    expect(r.map((x) => [x.pid, x.minutes])).toEqual([
      [4, 30],
      [2, 20]
    ])
    expect(r[1].startedAt).toBe(1_000_000_000 - 20 * MIN)
  })
  it('同一条命令的进程链（包装壳 / pnpm / vitest / esbuild）只报最上层，并记下合并数（TK-163）', () => {
    const wrapper = "/bin/zsh -c source /Users/u/.claude/shell-snapshots/snapshot-zsh-1.sh 2>/dev/null || true && eval 'pnpm test:e2e' < /dev/null && pwd -P >| /tmp/cwd"
    const procs = [
      p(1, 0, 'claude'),
      p(2, 1, wrapper, { elapsedMs: 20 * MIN }),
      p(3, 2, 'node pnpm.mjs test:e2e', { elapsedMs: 20 * MIN }),
      p(4, 3, 'node (vitest)', { elapsedMs: 19 * MIN }),
      p(5, 4, 'esbuild --service', { elapsedMs: 19 * MIN }),
      p(6, 4, 'node (vitest 1)', { elapsedMs: MIN }) // 没超时的子进程不计入
    ]
    const r = longRunning(procs, 1, 15 * MIN, [], 1_000_000_000)
    expect(r.map((x) => x.pid)).toEqual([2])
    expect(r[0].summary).toBe('pnpm test:e2e')
    expect(r[0].merged).toBe(3)
    // 终止仍是整棵树
    expect(killPlan(procs, 1, 2, 50)).toEqual({ kind: 'tree', pids: [2, 3, 4, 5, 6] })
  })
  it('互不相关的长命令各返回一条；中间一级未超时时，上下两级仍并入最上层', () => {
    const procs = [
      p(1, 0, 'claude'),
      p(2, 1, 'yarn test', { elapsedMs: 20 * MIN }),
      p(3, 2, 'node vitest.js', { elapsedMs: 20 * MIN }),
      p(4, 1, 'yarn build', { elapsedMs: 25 * MIN }),
      p(5, 4, 'tsc', { elapsedMs: MIN }),
      p(6, 5, 'tsserver-helper', { elapsedMs: 25 * MIN })
    ]
    const r = longRunning(procs, 1, 15 * MIN, [], 1_000_000_000)
    expect(r.map((x) => x.pid)).toEqual([4, 2])
    expect(r.find((x) => x.pid === 4)?.merged).toBe(1)
  })
  it('topCpu 按 CPU 降序取前 n，忽略 0', () => {
    const procs = [p(1, 0, 'a', { cpu: 5 }), p(2, 0, 'b', { cpu: 90 }), p(3, 0, 'c', { cpu: 0 }), p(4, 0, 'd', { cpu: 40 })]
    expect(topCpu(procs, 2).map((x) => x.pid)).toEqual([2, 4])
  })
})

describe('killPlan', () => {
  const session = p(1, 0, 'claude', { pgid: 100 })
  it('独立进程组：对整组发信号', () => {
    const procs = [session, p(2, 1, 'yarn test', { pgid: 200 })]
    expect(killPlan(procs, 1, 2, 50)).toEqual({ kind: 'group', pgid: 200 })
  })
  it('与会话共用进程组：只终止进程树，不动会话', () => {
    const procs = [session, p(2, 1, 'sh', { pgid: 100 }), p(3, 2, 'node', { pgid: 100 })]
    expect(killPlan(procs, 1, 2, 50)).toEqual({ kind: 'tree', pids: [2, 3] })
  })
  it('与 app 同组也只终止进程树', () => {
    const procs = [session, p(2, 1, 'sh', { pgid: 50 })]
    expect(killPlan(procs, 1, 2, 50)).toEqual({ kind: 'tree', pids: [2] })
  })
  it('不是会话子孙或进程已不存在：拒绝（即使在排除列表里也算子孙）', () => {
    const procs = [session, p(2, 1, 'node mcp-server', { pgid: 300 }), p(9, 0, 'other', { pgid: 900 })]
    expect(killPlan(procs, 1, 9, 50).kind).toBe('refuse')
    expect(killPlan(procs, 1, 77, 50).kind).toBe('refuse')
    expect(killPlan(procs, 1, 2, 50).kind).toBe('group')
  })
})

describe('npx 安装的 MCP 服务器与僵尸进程不报长时间运行（TK-281）', () => {
  const NOW = 1_000_000_000_000
  const proc = (pid: number, ppid: number, command: string, elapsedMs = 30 * MIN): ProcInfo => ({ pid, ppid, pgid: ppid, elapsedMs, cpu: 0, command })
  const procs = (): ProcInfo[] => [
    proc(1, 0, 'claude'),
    // npx 拉起的 MCP 服务器（不含 mcp-server 等名单特征）
    proc(2, 1, 'node /Users/u/.npm/_npx/a1b2/node_modules/.bin/claude-mermaid'),
    proc(3, 1, 'node /Users/u/.npm/_npx/c3d4/node_modules/some-mcp/dist/index.js'),
    // 僵尸进程
    proc(4, 1, '(zsh) <defunct>'),
    // 仍应报的普通长命令
    proc(5, 1, 'yarn test', 20 * MIN)
  ]

  it('命令行含 .npm/_npx/（无论是否经 .bin/）与 <defunct> 都不返回', () => {
    expect(longRunning(procs(), 1, 10 * MIN, DEFAULT_LONGRUN_EXCLUDE, NOW).map((x) => x.pid)).toEqual([5])
    expect(isNpxResident('node /Users/u/.npm/_npx/h/node_modules/.bin/x')).toBe(true)
    expect(isNpxResident('yarn test')).toBe(false)
  })

  it('TK-195 不回归：demo lsp / jdtls 仍被排除，普通长命令仍会报', () => {
    const ps: ProcInfo[] = [
      proc(1, 0, 'claude'),
      proc(2, 1, 'node demo.js lsp --class lsp-jdtls -- jdtls', 50 * MIN),
      proc(3, 1, 'vitest run tests/lsp/x.test.ts', 20 * MIN)
    ]
    expect(longRunning(ps, 1, 10 * MIN, DEFAULT_LONGRUN_EXCLUDE, NOW).map((x) => x.pid)).toEqual([3])
  })
})

describe('MCP 服务 / 防休眠进程默认排除（本机看板 TK-27）', () => {
  const run = (command: string): number[] => longRunning([p(1, 0, 'claude'), p(2, 1, command, { elapsedMs: 50 * MIN })], 1, 15 * MIN, DEFAULT_LONGRUN_EXCLUDE, 1_000_000_000).map((x) => x.pid)
  it('npx 形式的 MCP 服务、browser MCP 与 caffeinate 不被报为长时间运行', () => {
    for (const c of ['npx @playwright/mcp@latest', 'npx @browsermcp/mcp@latest', 'node /x/.npm/_npx/abc/node_modules/@playwright/mcp/cli.js --port 1', 'caffeinate -dis', 'npm exec browser-mcp@latest']) {
      expect(run(c), c).toEqual([])
    }
  })
  it('普通长命令里只是路径 / 参数带 mcp 字样（不含 mcp@ 等排除子串）的仍会报', () => {
    for (const c of ['vitest run tests/mcp/foo.test.ts', 'node scripts/check-mcp-config.js']) expect(run(c)).toEqual([2])
  })
})
