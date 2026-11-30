import { describe, expect, it } from 'vitest'
import { discussionPathOf, extractTitle, kindOfFile, mergeMessages, normalizeArtifactDir, safeRelPath, searchableText } from '../../src/shared/artifacts'

describe('Artifact 公共规则（TK-339）', () => {
  it('文件类型：md / html 是文档，讨论文件与其他文件不是', () => {
    expect(kindOfFile('a.md')).toBe('md')
    expect(kindOfFile('A.HTML')).toBe('html')
    expect(kindOfFile('a.htm')).toBe('html')
    expect(kindOfFile('a.discussion.json')).toBeUndefined()
    expect(kindOfFile('a.png')).toBeUndefined()
  })

  it('讨论文件路径：在主文件旁边，与主文件同名', () => {
    expect(discussionPathOf('a/b.md')).toBe('a/b.discussion.json')
    expect(discussionPathOf('top.html')).toBe('top.discussion.json')
    expect(discussionPathOf('report/index.html')).toBe('report/index.discussion.json')
  })

  it('标题：md 第一个一级标题（跳过代码块）、html 的 <title>，都没有时用 fallback', () => {
    expect(extractTitle('md', '前言\n## 二级\n# 真正的标题 #\n# 第二个', 'f')).toBe('真正的标题')
    expect(extractTitle('md', '```\n# 代码里的\n```\n# 正文标题', 'f')).toBe('正文标题')
    expect(extractTitle('md', '没有标题', 'fallback')).toBe('fallback')
    expect(extractTitle('html', '<html><head><title> 报告 &amp; 图表 </title></head></html>', 'f')).toBe('报告 & 图表')
    expect(extractTitle('html', '<html></html>', 'idx')).toBe('idx')
  })

  it('html 搜索文本去掉 script / style 与标签', () => {
    expect(searchableText('html', '<style>.x{}</style><p>你好 <b>世界</b></p><script>var a=1</script>')).toBe(' 你好 世界 ')
  })

  it('artifactDir：仓库内相对路径；绝对路径、..、根目录、.git 拒绝', () => {
    expect(normalizeArtifactDir(' ./docs/artifacts/ ')).toEqual({ dir: 'docs/artifacts' })
    expect(normalizeArtifactDir('/abs')).toHaveProperty('error')
    expect(normalizeArtifactDir('docs/../..')).toHaveProperty('error')
    expect(normalizeArtifactDir('.')).toHaveProperty('error')
    expect(normalizeArtifactDir('.git/x')).toHaveProperty('error')
  })

  it('路径穿越被拒绝', () => {
    expect(safeRelPath('a/./b.md')).toBe('a/b.md')
    expect(safeRelPath('a\\b.md')).toBe('a/b.md')
    for (const bad of ['../x.md', 'a/../../x', '/etc/passwd', 'C:/x', '', 'a/.git/config', 'a\0b']) expect(safeRelPath(bad)).toBeUndefined()
  })

  it('讨论合并：按时间排序并去重', () => {
    const a = [{ at: '2026-11-30T01:00:00.000Z', actor: 'user', body: '问' }]
    const b = [
      { at: '2026-11-30T00:30:00.000Z', actor: 'user', body: '更早' },
      { at: '2026-11-30T01:00:00.000Z', actor: 'user', body: '问' },
      { at: '2026-11-30T02:00:00.000Z', actor: 'flagship-architect', body: '答' }
    ]
    expect(mergeMessages(a, b).map((m) => m.body)).toEqual(['更早', '问', '答'])
  })
})
