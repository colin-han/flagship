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
