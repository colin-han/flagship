import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 端到端测试的隔离环境（TK-187）：
 * - 临时数据目录（FLAGSHIP_APP_DATA_DIR）：app 以 dev 模式（未打包）运行时数据目录是 <root>/Flagship-dev，
 *   与真实安装完全隔离，MCP 端口也随机；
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

/** stub claude 二进制：模拟 app 用到的子命令（--bg / agents --json / stop / attach / -p 探测），从不连网。 */
function stubScript(stateFile: string, countFile: string): string {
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
    # 凭据探测（claude -p ping ...）：直接成功
    ;;
  *)
    ;;
esac
exit 0
`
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

  const mcpPort = 40000 + Math.floor(Math.random() * 20000)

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

  // app 设置：claude 指向 stub、随机 MCP 端口、关掉通知 / 自动更新 / 休眠阻止
  await writeFile(
    join(dataDir, 'settings.json'),
    JSON.stringify({ claudePath: claudeStub, mcpPort, notifications: false, autoUpdate: false, hotUpdate: false, preventIdleSleep: false })
  )

  const launchEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) launchEnv[k] = v
  launchEnv.FLAGSHIP_APP_DATA_DIR = appDataRoot
  // 默认无打扰：窗口不显示、不抢焦点、不发通知（见 src/main/e2eMode.ts）；E2E_HEADED=1 时显示窗口便于调试
  launchEnv.FLAGSHIP_E2E = '1'
  launchEnv.HOME = home
  return { root, home, appDataRoot, dataDir, repoPath, worktreeRoot, claudeStub, mcpPort, launchEnv }
}

/** 截图存档目录（test-results/ 已加入 .gitignore）。 */
export function screenshotPath(name: string): string {
  return join('test-results', 'screenshots', `${name}.png`)
}
