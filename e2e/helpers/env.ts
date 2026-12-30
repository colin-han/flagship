import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 端到端测试的隔离环境（TK-187）：
 * - 临时数据目录（FLAGSHIP_APP_DATA_DIR）：app 以 dev 模式（未打包）运行时数据目录是 <root>/Flagship-dev，
 *   与真实安装完全隔离；MCP 端口向系统要一个当前空闲的端口（不随机猜，避免与并行运行的实例 / 其他进程撞端口）；
 * - 每个 app 实例一套独立的临时目录，`closeApp` 结束时整体删除（TK-240），不留给下一次运行；
 * - 临时 HOME：`~/.claude.json` 预先把测试仓库标记为已信任（trust.ts 读 os.homedir()，优先 $HOME），
 *   stub claude 二进制经 settings.json 的 claudePath 注入，任何流程都不会碰真实 claude。
 */

export interface E2eEnv {
  root: string
  home: string
  appDataRoot: string
  dataDir: string
  repoPath: string
  worktreeRoot: string
  claudeStub: string
  mcpPort: number
  /** 传给 _electron.launch 的环境变量（叠加在 process.env 上） */
  launchEnv: Record<string, string>
}

/** stub claude 二进制：模拟 app 用到的子命令（--bg / agents --json / stop / attach / -p 探测 / 无参数的交互式信任提示），从不连网。 */
function stubScript(stateFile: string, countFile: string): string {
  const chat = `"${process.execPath}" "${join(__dirname, 'stubChat.mjs')}"`
  return `#!/bin/bash
# 端到端测试用的 stub claude（TK-187）：记录启动的后台会话、报告存活列表。
STATE="${stateFile}"
COUNT="${countFile}"
case "$1" in
  --bg)
    prev=""; name=""
    for a in "$@"; do
      if [ "$prev" = "-n" ]; then name="$a"; fi
      prev="$a"
    done
    n=$(cat "$COUNT" 2>/dev/null || echo 0)
    n=$((n+1))
    echo "$n" > "$COUNT"
    id="bg-$n"
    printf '{"id":"%s","sessionId":"sess-%s","name":"%s","cwd":"%s","kind":"background","pid":%s,"status":"idle"}\\n' "$id" "$n" "$name" "$PWD" "$$" >> "$STATE"
    echo "backgrounded · $id · $name"
    ;;
  agents)
    if [ ! -s "$STATE" ]; then echo "[]"; exit 0; fi
    awk 'BEGIN{printf "["} NR>1{printf ","} {printf "%s", $0} END{printf "]\\n"}' "$STATE"
    ;;
  stop)
    target="$2"
    if [ -s "$STATE" ]; then
      grep -v "\\"id\\":\\"$target\\"" "$STATE" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
    fi
    ;;
  attach)
    echo "stub attach: $2"
    sleep 2147483647
    ;;
  -p)
    # 建项目助手的 stream-json 多轮会话（TK-478）：交给 Node 写的 stub
    for a in "$@"; do
      if [ "$a" = "--input-format" ]; then exec ${chat} "$@"; fi
    done
    # 验证 agent 选测试（D-163）：$HOME/.claude-stub-verify 里是它的回复（JSON 字符串），没有就当作出错
    for a in "$@"; do
      case "$a" in
        # 分析漏选（TK-688）：回复放在 $HOME/.claude-stub-coach
        *你负责改进*)
          cat > /dev/null
          printf '{"type":"result","is_error":false,"result":%s,"modelUsage":{}}\\n' "$(cat "$HOME/.claude-stub-coach")"
          exit 0 ;;
        *合并前的验证*)
          cat > /dev/null
          printf '{"type":"result","is_error":false,"result":%s,"modelUsage":{}}\\n' "$(cat "$HOME/.claude-stub-verify")"
          exit 0 ;;
      esac
    done
    # 活动总结（TK-540，claude -p --no-session-persistence）：回固定结果；$HOME/.claude-stub-activity 可指定文字
    for a in "$@"; do
      if [ "$a" = "--no-session-persistence" ]; then
        cat > /dev/null
        text=$(cat "$HOME/.claude-stub-activity" 2>/dev/null || echo "编写单元测试")
        printf '{"type":"result","is_error":false,"result":"%s","usage":{"input_tokens":1500,"output_tokens":12},"modelUsage":{"claude-haiku-4-5":{}}}\\n' "$text"
        exit 0
      fi
    done
    # 调研助手：等到 $HOME/.claude-stub-research 出现（最多 60 秒）再给出结果，便于看进行中的样子
    for a in "$@"; do
      if [ "$a" = "--strict-mcp-config" ]; then
        cat > /dev/null
        for _ in $(seq 300); do [ -f "$HOME/.claude-stub-research" ] && break; sleep 0.2; done
        printf '{"type":"result","is_error":false,"session_id":"stub-research","result":"<answer>导出时每 **500 行**分一个文件。</answer><summary>每 500 行一个文件</summary><evidence>README.md:1 说明了分文件规则</evidence><uncertain>没有看到相关测试</uncertain><needs_lead></needs_lead>","modelUsage":{"claude-sonnet-5":{"inputTokens":6000,"outputTokens":800}}}\\n'
        exit 0
      fi
    done
    # 凭据探测（claude -p ping ...）：默认直接成功。
    # 临时 HOME 里有 $HOME/.claude-stub-official-ping-fails 时，模拟"没有官方登录"：
    # --settings 里 ANTHROPIC_BASE_URL 为空（claude-official 把它清掉了）就失败，自定义 provider（设了地址）照常成功。
    if [ -f "$HOME/.claude-stub-official-ping-fails" ]; then
      prev=""; settings=""
      for a in "$@"; do
        if [ "$prev" = "--settings" ]; then settings="$a"; fi
        prev="$a"
      done
      case "$settings" in
        *'"ANTHROPIC_BASE_URL":""'*) echo "Invalid API key" >&2; exit 1 ;;
      esac
    fi
    ;;
  "")
    # 交互式 claude（「去信任」临时终端，TK-254）：模拟 Claude Code 的信任提示；
    # 选 1 = 接受，像真实 claude 一样把当前目录写进 $HOME/.claude.json（先写临时文件再改名），然后停在会话里等 app 结束它；
    # 其他 = 拒绝并退出。写 .claude.json 的是这个 stub（代表 Claude Code），app 自己从不写。
    echo "Do you trust the files in this folder?"
    echo "$(pwd -P)"
    echo " 1. Yes, proceed"
    echo " 2. No, exit"
    read -r ans
    if [ "$ans" != "1" ]; then echo "已拒绝"; exit 1; fi
    cfg="$HOME/.claude.json"
    dir="$(pwd -P)"
    entry="\\"$dir\\":{\\"hasTrustDialogAccepted\\":true}"
    if [ -s "$cfg" ] && grep -q '"projects":{"' "$cfg"; then
      sed "s|\\"projects\\":{|\\"projects\\":{$entry,|" "$cfg" > "$cfg.tmp"
    else
      printf '{"projects":{%s}}' "$entry" > "$cfg.tmp"
    fi
    mv "$cfg.tmp" "$cfg"
    echo "Welcome to Claude Code (stub)"
    sleep 2147483647
    ;;
  *)
    ;;
esac
exit 0
`
}

/** 向系统要一个当前空闲的本机端口：监听 0 号端口拿到分配的端口号后立即释放。 */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error('拿不到空闲端口'))))
    })
  })
}

/** 删除一次运行的全部临时文件（数据目录、HOME、测试仓库、worktree、stub）。E2E_KEEP_TMP=1 时保留以便排查。 */
export async function disposeE2eEnv(env: E2eEnv): Promise<void> {
  if (process.env.E2E_KEEP_TMP === '1') return
  await rm(env.root, { recursive: true, force: true, maxRetries: 3 })
}

export async function makeE2eEnv(): Promise<E2eEnv> {
  const root = await mkdtemp(join(tmpdir(), 'flagship-e2e-'))
  const home = join(root, 'home')
  const appDataRoot = join(root, 'appdata')
  const dataDir = join(appDataRoot, 'Flagship-dev')
  const repoPath = join(root, 'repo')
  const worktreeRoot = join(root, 'worktrees')
  const bin = join(root, 'bin')
  await mkdir(join(home, '.local', 'bin'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await mkdir(repoPath, { recursive: true })
  await mkdir(worktreeRoot, { recursive: true })
  await mkdir(bin, { recursive: true })

  const mcpPort = await freePort()

  // 测试仓库：带一次提交的普通仓库（默认主工作分支 main）
  const git = (args: string[]): void => {
    execFileSync('git', args, { cwd: repoPath, stdio: 'ignore' })
  }
  git(['init', '-b', 'main'])
  execFileSync('git', ['config', 'user.email', 'e2e@example.invalid'], { cwd: repoPath, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'e2e'], { cwd: repoPath, stdio: 'ignore' })
  await writeFile(join(repoPath, 'README.md'), '# e2e 测试仓库\n')
  git(['add', 'README.md'])
  git(['commit', '-m', 'init'])
  const repoReal = await realpath(repoPath)

  // 信任配置：把测试仓库标记为已被 Claude Code 信任（trust.ts 只读检查）
  await writeFile(join(home, '.claude.json'), JSON.stringify({ projects: { [repoReal]: { hasTrustDialogAccepted: true } } }))

  // stub claude
  const claudeStub = join(bin, 'claude')
  await writeFile(claudeStub, stubScript(join(root, 'stub-sessions.jsonl'), join(root, 'stub-count')))
  await chmod(claudeStub, 0o755)

  // app 设置：claude 指向 stub、空闲 MCP 端口、关掉通知 / 自动更新 / 休眠阻止
  await writeFile(
    join(dataDir, 'settings.json'),
    JSON.stringify({ claudePath: claudeStub, mcpPort, notifications: false, autoUpdate: false, preventIdleSleep: false, modelProfiles: { 'Claude Official': officialProfile() } })
  )

  // 首次启动欢迎页（TK-453）：默认标记为已看过，免得遮住其余用例；覆盖欢迎页的用例在 beforeLaunch 里删掉这个文件
  await writeFile(join(dataDir, 'welcome-seen'), 'e2e\n')

  const launchEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) launchEnv[k] = v
  launchEnv.FLAGSHIP_APP_DATA_DIR = appDataRoot
  // 默认无打扰：窗口不显示、不抢焦点、不发通知（见 src/main/e2eMode.ts）；E2E_HEADED=1 时显示窗口便于调试
  launchEnv.FLAGSHIP_E2E = '1'
  launchEnv.HOME = home
  // 智能 Profile（TK-333）：网关从文件读（缺省不存在 = 无网关），e2e 从不执行真实的 route / arp / ping
  launchEnv.FLAGSHIP_GATEWAY_FILE = join(root, 'gateway.json')
  return { root, home, appDataRoot, dataDir, repoPath, worktreeRoot, claudeStub, mcpPort, launchEnv }
}

/** 截图存档目录（test-results/ 已加入 .gitignore）。 */
export function screenshotPath(name: string): string {
  return join('test-results', 'screenshots', `${name}.png`)
}

/** 默认模型 Profile `Claude Official`（新建项目必须引用一个 Profile，TK-298）：6 个槽位，provider 都是 claude-official。 */
function officialProfile(): Record<string, { model: string; modelProvider: string }> {
  const slot = (model: string): { model: string; modelProvider: string } => ({ model, modelProvider: 'claude-official' })
  return { plan: slot('opus'), triage: slot('haiku'), reviewer: slot('sonnet'), 'worker-high': slot('opus'), 'worker-middle': slot('sonnet'), 'worker-low': slot('haiku') }
}
