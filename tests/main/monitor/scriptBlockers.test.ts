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

describe('仍漏判的写法与常见误报（TK-674）', () => {
  const entries = ['docs', 'VERSION', 'e2e', 'src']
  const check = (script: string, extra: string[] = []): string[] => monitorScriptBlockers(script, { oldDir: '/repo-worktrees/m-1', entries: [...entries, ...extra] })

  it.each([
    'cat console.log',
    'tail -F console.log | grep x',
    'cat notes',
    'chmod +x notes',
    'chmod 755 notes',
    'while read -r l; do :; done < notes',
    'echo x > state',
    'done_count=1; : > marker',
    'grep -c ERROR notes',
    "find /tmp -name '*.x' -exec cat notes \\;",
    "find /tmp -name '*.x' -exec mytool {} \\;",
    "find /tmp -execdir ./fix {} +",
    'find /tmp -ok cat notes \\;',
    'find /tmp -fprint found',
    'ps | awk \'{ system("cat notes") }\'',
    "ps | awk '{ system($1) }'",
    'ps | awk \'BEGIN { while ((getline l < "notes") > 0) print l }\'',
    "ps | awk -v f=\"$F\" '{ getline l < f }'",
    'ps | awk \'{ "cat notes" | getline l }\'',
    'ps | awk \'{ print $1 > "out" }\'',
    'ps | awk \'{ printf("%s", $1) >> "out" }\'',
    'ps | awk \'{ print $1 | "tee notes" }\'',
    "ps | awk -f /opt/demo/prog.awk",
    'ps | xargs cat notes',
    'ps | xargs -a list echo',
    'env -u X cat notes',
    'env -S "cat notes"',
    'nohup cat notes',
    'timeout 5 cat notes',
    'timeout 5 git log -1',
    'flock /tmp/l mytool',
    "bash -c 'cat notes'",
    "bash -c 'git log -1'",
    'eval "$CMD"',
    'builtin eval "$CMD"',
    "trap 'cat notes' EXIT",
    'x="${X:-$(cat notes)}"',
    'n=$(( $(cat notes) + 1 ))',
    "osascript -e 'do shell script \"cat notes\"'"
  ])('报出原因：%s', (script) => {
    expect(check(script)).not.toEqual([])
  })

  it.each([
    'tail -F "$HOME/Library/Application Support/Demo/x.log"',
    'cat "$HOME/Library/Application Support/Demo/e2e docs.txt"',
    '# 跑完 e2e 之后看 docs\necho ok',
    'ps | awk \'{ # e2e 的进程\n if ($1 ~ /e2e/) print "e2e src/x" }\'',
    'ps | awk -F : -v n=1 \'$2 > n { print $1 > "/dev/stderr" }\'',
    'ps | awk \'{ system("date"); "date" | getline d; if (length(d) > 3) print d }\'',
    "find /tmp -name '*.x' -exec rm -f {} \\;",
    "find /tmp -type f -exec cat {} +",
    'cut -d , -f 1 < "$F" | head -n 5 | tail -n +2 | sort -k 2 -t :',
    'jq -r .status "$F"',
    "sed -i '' -e s/a/b/ \"$F\"",
    'chmod +x "$F" && chmod 600 "$F"',
    'node -e "console.log(Date.now())"',
    'if command -v flagship >/dev/null 2>&1; then flagship sessions --json; fi',
    'CLI="$(command -v flagship || echo "$HOME/.local/bin/flagship")"\n"$CLI" events --follow',
    'CLI="$HOME/.local/bin/flagship"\n${CLI} send --project demo --to W-0 --from e2e --message "看 docs"',
    '"$HOME/.local/bin/flagship" export --project demo --out "$HOME/x"'
  ])('不依赖原目录：%s', (script) => {
    expect(check(script)).toEqual([])
  })

  it.each([
    'CLI="$(command -v mytool || echo "$HOME/.local/bin/mytool")"\n"$CLI" run',
    'CLI="$(command -v flagship || echo ./flagship)"\n"$CLI" sessions',
    'CLI="$(command -v flagship)"\nCLI="$OTHER"\n"$CLI" sessions',
    'CLI="$(command -v flagship)"\nread -r CLI\n"$CLI" sessions',
    'CLI="$(command -v flagship)"; "$OTHER" sessions',
    '"$CLI" sessions',
    '/opt/demo/flagship sessions',
    'flagship export --project demo --out backup',
    'flagship export --project demo --out=backup',
    'command mytool'
  ])('其他变量命令与 CLI 的相对输出仍算依赖：%s', (script) => {
    expect(check(script)).not.toEqual([])
  })

  const py = (code: string, flags = '-u -I'): string => `ps | python3 ${flags} -c '${code}'`

  it.each([
    py('import json, re, sys, time\nfrom datetime import datetime\n# open 只在注释里\nfor line in sys.stdin:\n  e = json.loads(line)\n  if re.search("exec|open|os", e.get("cwd", "")): print(f"{datetime.now()} {e[\'status\']} stat", flush=True)'),
    py('import json, sys\nprint("system rename exists")', '-u')
  ])('只用安全标准库、从标准输入读的 Python 可以放行：%s', (script) => {
    expect(check(script)).toEqual([])
  })

  it.each([
    py('import sys\nopen("x")'),
    py('import os\nprint("a")\nos.listdir()'),
    py('import subprocess'),
    py('import pathlib'),
    py('import helper'),
    py('__import__("o" + "s")'),
    py('exec("x=1")'),
    py('eval("1")'),
    py('import sys\nsys.path.insert(0, "x")'),
    py('import sys\nsys.modules["o"+"s"]'),
    py('getattr(__builtins__, "op" + "en")("x")'),
    py('import sys\nprint(f"{open(1)}")')
  ])('拿不准的 Python 仍算依赖：%s', (script) => {
    expect(check(script)).not.toEqual([])
  })

  it('不带 -I 时原目录里的同名模块会被导入', () => {
    const script = py('import json, sys\nprint("open")', '-u')
    expect(check(script, ['json.py'])).not.toEqual([])
    expect(check(py('import json, sys\nprint(1)', '-u -I'), ['json.py'])).toEqual([])
  })

  it('采样循环 + CLI 事件流 + Python 过滤的合成脚本可以迁移', () => {
    const script = `#!/bin/bash
# 采样 e2e 进程，并把 Flagship 事件里的告警打出来（不读当前目录，docs 只是说明）
set -uo pipefail
STATE="$HOME/Library/Application Support/Demo Watch"
mkdir -p "$STATE"
CLI="$(command -v flagship || echo "$HOME/.local/bin/flagship")"

sample() {
  while true; do
    ps -Ao pid,pcpu,comm | awk -v limit=80 'NR > 1 && $2 > limit {
      # e2e 进程
      printf "%s %s e2e/src\\n", $1, $2
    }' >> "$STATE/cpu sample.log"
    sleep 60
  done
}

sample &
"$CLI" events --follow | python3 -u -I -c '
import json, re, sys, time
from datetime import datetime

for line in sys.stdin:
    try:
        e = json.loads(line)
    except ValueError:
        continue
    if re.search("error|open", e.get("text", "")):
        print(f"{datetime.now():%H:%M} {e.get(\\"project\\")}: {e.get(\\"text\\")}", flush=True)
'
`
    expect(check(script)).toEqual([])
  })
})
