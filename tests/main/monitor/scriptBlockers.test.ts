import { describe, expect, it } from 'vitest'
import { monitorScriptBlockers } from '../../../src/main/monitor/scriptBlockers'

const of = (script: string): string[] => monitorScriptBlockers(script, { oldDir: '/repo-worktrees/m-1', entries: ['docs', 'VERSION', 'test', '.git'] })

describe('监视脚本能不能换运行目录（TK-660）', () => {
  it.each([
    'tail -F /var/log/demo.log | grep --line-buffered ERROR',
    'while true; do curl -s -H "Content-Type: application/json" https://example.com/api/health; sleep 60; done',
    'git -C "$FLAGSHIP_REPO" log -1 # 看 docs/x.md',
    'git -C "$FLAGSHIP_INTEGRATION_DIR" status --porcelain',
    'test -f "$HOME/flag" && echo yes | sed s/yes/no/',
    'find /var/log -name "*.log" -newer "$HOME/mark"'
  ])('不依赖原目录：%s', (script) => {
    expect(of(script)).toEqual([])
  })

  it.each([
    ['cat /repo-worktrees/m-1/a', '写死了原 worktree'],
    ['ls "$FLAGSHIP_WORKTREE"', 'FLAGSHIP_WORKTREE'],
    ['echo "$(pwd)"', '当前目录'],
    ['git log -1', '直接运行 git'],
    ['while true; do git -C sub fetch; sleep 60; done', '直接运行 git'],
    ['cat VERSION', '相对路径'],
    ['bash ./check.sh', '相对路径'],
    ['tail -F app.log', '相对路径'],
    ['echo x >> state.json', '相对路径'],
    ['cd ..', '相对路径'],
    ['volta run yarn test', 'volta'],
    ['find . -name x', 'find'],
    ['eval "$CMD"', 'eval']
  ])('依赖原目录：%s', (script, reason) => {
    expect(of(script).join('；')).toContain(reason)
  })
})

describe('默认读当前目录的写法（TK-672）', () => {
  it.each([
    'ls',
    'ls -la | head -5',
    'n=$(ls | wc -l)',
    'du -sh',
    'du -d 1',
    'tree -L 2',
    'ls /var/log backup',
    'rg ERROR',
    'rg -n -g "*.ts" TODO',
    'rg --files',
    'rg "$PATTERN"',
    'grep -r ERROR',
    'grep -Rn "a b"',
    'grep --recursive -e ERROR',
    'ag TODO',
    'fd report',
    'ps aux | fd report',
    'for f in *; do echo "$f"; done',
    'files=(*)',
    'cat *.log',
    'wc -l app?.[0-9]',
    'if true; then\n  cat *.txt\nfi'
  ])('依赖原目录：%s', (script) => {
    expect(of(script)).not.toEqual([])
  })

  it.each([
    'ls /var/log',
    'ls -la "$HOME/logs" | head -5',
    'du -sh /var/log ~/Library/Logs',
    'tree -L 2 "$FLAGSHIP_INTEGRATION_DIR"',
    'rg ERROR /var/log/demo',
    'rg --files "$HOME/demo"',
    'ps aux | rg node',
    'ps aux | grep node',
    'ps aux |\n  grep -r node',
    'grep -r ERROR /var/log',
    'grep -rn -m 1 -e ERROR "$FLAGSHIP_INTEGRATION_DIR"',
    'rg node < /var/log/demo.log',
    'fd report /var/log',
    'ag TODO /opt/demo',
    'cat /var/log/*.log "$HOME"/*.txt',
    'for f in /var/log/*.log; do echo "$f"; done',
    'echo "*" \'a?\' \\*',
    'case "$x" in *ERROR*|warn?) echo bad ;; *) echo ok ;; esac',
    'if [[ "$x" == *ERROR* ]]; then echo "${x#*:} $? $((2 * 3))"; fi',
    '[ -n "$x" ] && echo "${arr[@]}"',
    'hosts=(alpha beta)\nwarned+=(\n  "$x"\n)',
    '# ls 和 cat *.log 只出现在注释里\necho ok',
    'cat <<EOF\nls\n*\nEOF'
  ])('不依赖原目录：%s', (script) => {
    expect(of(script)).toEqual([])
  })

  it.each([
    ['python3 -c "import os; print(os.listdir())"', '内联代码'],
    ['python3 -c "print(open(\'state\').read())"', '内联代码'],
    ['node -e "console.log(process.cwd())"', '内联代码'],
    ['python3 <<EOF\nimport glob\nprint(glob.iglob("*.log"))\nEOF', '内联代码'],
    ['node - <<\'EOF\'\nrequire("./helper")\nEOF', '内联代码'],
    ['python3 -c "import helper; helper.run()"', '判断不了'],
    ['python3 -c "$CODE"', '判断不了'],
    ['python3 -c "open(p).read()"', '判断不了'],
    ['curl -s https://example.com/run | python3', '判断不了'],
    ['python3 -m demo_check', '判断不了'],
    ['bash -c "ls"', 'ls']
  ])('解释器内联代码算依赖：%s', (script, reason) => {
    expect(of(script).join('；')).toContain(reason)
  })

  it.each([
    'python3 -c "import json,sys; print(json.load(sys.stdin)[\'status\'])"',
    'node -e "console.log(Date.now())"',
    'node -e "const s = require(\'fs\').readFileSync(0, \'utf8\'); console.log(JSON.parse(s).ok)"',
    'python3 - <<EOF\nimport os, time\nprint(time.time(), os.environ.get("HOME"))\nEOF',
    'bash -c "date; sleep 1"',
    'python3 --version'
  ])('内联代码不碰文件：%s', (script) => {
    expect(of(script)).toEqual([])
  })

  it.each([
    '/opt/demo/bin/check',
    '"$HOME/bin/check.sh" --once',
    'while true; do ~/tools/probe; sleep 60; done',
    'source "$HOME/env.sh"',
    'python3 /opt/demo/check.py',
    'bash /opt/demo/check.sh',
    'demo-check --once',
    '"$CHECKER" --once',
    'echo x | xargs /opt/demo/bin/check',
    'curl -sO https://example.com/a.json'
  ])('外部程序可能读当前目录，判断不了：%s', (script) => {
    expect(of(script).join('；')).toMatch(/判断不了|当前目录/)
  })

  it.each([
    '/bin/ps aux | /usr/bin/awk \'{print $1}\'',
    'log() { echo "$(date) $*"; }\nlog start',
    'timeout 10 curl -s https://example.com/health'
  ])('常见系统命令与脚本内函数不算：%s', (script) => {
    expect(of(script)).toEqual([])
  })

  it('典型的 ps + awk + curl 定时巡检仍能迁移', () => {
    const script = `#!/bin/bash
set -uo pipefail
LIMIT=\${LIMIT:-80}
STATE="$HOME/.demo-watch"

report() {
  echo "[$(date '+%F %T')] $*"
}

while true; do
  ps -Ao pid,pcpu,comm | awk -v limit="$LIMIT" 'NR > 1 && $2 > limit {
    printf "%s %s %s\\n", $1, $2, $3
  }' | while read -r pid cpu name; do
    report "CPU 偏高 pid=$pid \${cpu}% $name"
  done
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:8080/health?full=1" || echo 000)
  case "$code" in
    2*) : ;;
    *) report "健康检查失败 $code" ;;
  esac
  [[ $code == 000 ]] && sleep $((10 * 2))
  sleep 60
done
`
    expect(of(script)).toEqual([])
  })
})
