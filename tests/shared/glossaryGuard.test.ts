/**
 * 守护（TK-716）：名词表（docs/requirements/glossary.md）里能准确判断的旧叫法不要再写进代码与提示词。
 * 容易误判的（「讨论」「主题」「认领」等，另有合法意思）不在这里。匹配历史数据的字面量登记在下面。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../..')
const DIRS = ['src', 'packages', 'resources', 'scripts']

/** 旧叫法 → 现在的叫法 */
const BANNED: Record<string, string> = {
  集成目录: '主工作目录',
  '集成 worktree': '主工作目录',
  集成分支: '主工作分支',
  主任务: '父任务',
  跨项目话题: '跨项目消息',
  审查讨论: '审查话题',
  问题陈述: '正文',
  调研助理: '调研助手',
  '只读临时 agent': '调研助手',
  一次性审查: '合并审查',
  监视会话: 'Monitor',
  定时任务: '计划任务',
  预合并: '试合并',
  提交合并: '请求合并',
  合并前检查: '合并检查',
  '主/子任务': '父/子任务',
  主题历史: '正文历史'
}

/** 识别改名前写下的数据要用到旧文字的文件 */
const LEGACY: Record<string, string[]> = {
  'src/shared/eventAction.ts': ['集成目录', '主任务', '只读临时 agent'],
  'src/main/store/timeline/timelineMigration.ts': ['问题陈述'],
  'packages/board-core/src/discussionLog.ts': ['问题陈述']
}

function files(dir: string): string[] {
  // lib / dist / out 是构建产物，不进 git
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name)
    if (d.isDirectory()) return ['node_modules', 'tests', 'dist', 'out', 'lib'].includes(d.name) ? [] : files(path)
    return /\.(tsx?|mjs|cjs|js|sh|md|json|css|html)$/.test(d.name) ? [path] : []
  })
}

describe('名词表里的旧叫法', () => {
  it('代码与提示词里没有', () => {
    const found = DIRS.flatMap((d) => files(join(ROOT, d))).flatMap((path) => {
      const file = relative(ROOT, path)
      return readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, i) =>
          Object.entries(BANNED)
            .filter(([old]) => line.includes(old) && !LEGACY[file]?.includes(old))
            .map(([old, now]) => `${file}:${i + 1} 「${old}」应写「${now}」`)
        )
    })
    expect(found).toEqual([])
  })
})
