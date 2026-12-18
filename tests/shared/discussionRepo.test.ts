import { describe, expect, it } from 'vitest'
import { fuzzyPathScore, looksLikeNewFilePath, looksLikeRepoPath, normalizeRepoPath, repoBindingState, repoDocKind, repoDocTitle, repoStateText, topicMainForRepoPath } from '../../src/shared/discussionRepo'

describe('讨论绑定仓库文件：路径规则（D-74 §2.2）', () => {
  it('规范化合法路径，识别文档类型', () => {
    expect(normalizeRepoPath(' ./docs//a.md ')).toEqual({ path: 'docs/a.md', kind: 'md' })
    expect(normalizeRepoPath('docs\\b.markdown')).toEqual({ path: 'docs/b.markdown', kind: 'md' })
    expect(normalizeRepoPath('slides/intro.slide.html')).toEqual({ path: 'slides/intro.slide.html', kind: 'html' })
    expect(normalizeRepoPath('x.HTM')).toEqual({ path: 'x.HTM', kind: 'html' })
  })

  it('其余文本文件（D-7）：代码、配置、没有扩展名的文件都可以绑定，类型是 text；图片与旧的 Artifact 讨论记录文件不能', () => {
    expect(normalizeRepoPath('src/main/index.ts')).toEqual({ path: 'src/main/index.ts', kind: 'text' })
    expect(normalizeRepoPath('package.json')).toEqual({ path: 'package.json', kind: 'text' })
    expect(normalizeRepoPath('Makefile')).toEqual({ path: 'Makefile', kind: 'text' })
    expect(normalizeRepoPath('docs/a.txt')).toEqual({ path: 'docs/a.txt', kind: 'text' })
    expect(normalizeRepoPath('x.svg')).toEqual({ error: '图片不能绑定讨论：x.svg' })
    expect(repoDocKind('docs/a.md')).toBe('md')
    expect(repoDocKind('docs/a.html')).toBe('html')
    expect(repoDocKind('src/a.ts')).toBe('text')
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif']) expect(repoDocKind(`img/a.${ext.toUpperCase()}`)).toBeUndefined()
  })

  it.each([
    ['', '不能为空'],
    ['/etc/a.md', '绝对路径'],
    ['C:/a.md', '绝对路径'],
    ['docs/../../a.md', '..'],
    ['.github/a.md', '以 . 开头'],
    ['docs/.hidden/a.md', '以 . 开头'],
    ['.git/a.md', '以 . 开头'],
    ['node_modules/pkg/README.md', 'node_modules'],
    ['docs/a.PNG', '图片'],
    ['img/photo.jpeg', '图片'],
    ['docs/a.discussion.json', '不能绑定']
  ])('拒绝 %s', (raw, reason) => {
    const r = normalizeRepoPath(raw)
    expect('error' in r && r.error).toContain(reason)
    expect(looksLikeRepoPath(raw)).toBe(false)
  })

  it('topic 主文件名与标题', () => {
    expect(topicMainForRepoPath('a/intro.slide.html')).toBe('index.slide.html')
    expect(topicMainForRepoPath('a/page.html')).toBe('index.html')
    expect(repoDocTitle('docs/plan.md', '前言\n# 计划 #\n')).toBe('计划')
    expect(repoDocTitle('docs/plan.md', '没有标题')).toBe('plan')
    expect(repoDocTitle('docs/p.html', '<title> 周报 </title>')).toBe('周报')
    // 文本文件：一律用文件名（去扩展名），不从内容里找标题
    expect(repoDocTitle('src/main/index.ts', '# 不是标题\nexport {}')).toBe('index')
    expect(repoDocTitle('Makefile', 'all:')).toBe('Makefile')
  })

  it('「新建文档」项只对像一个新文件路径的输入给出（带目录，或文件名带扩展名）', () => {
    expect(looksLikeNewFilePath('docs/x')).toBe(true)
    expect(looksLikeNewFilePath('notes.md')).toBe(true)
    expect(looksLikeNewFilePath('./a/b/c.ts')).toBe(true)
    // 任意文本文件都能绑定之后，@ 一个会话名 / 讨论号不应该冒出「新建文档 arch」
    expect(looksLikeNewFilePath('arch')).toBe(false)
    expect(looksLikeNewFilePath('worker-1')).toBe(false)
    expect(looksLikeNewFilePath('D-1')).toBe(false)
    expect(looksLikeNewFilePath('Makefile')).toBe(false)
    expect(looksLikeNewFilePath('docs/a.png')).toBe(false)
    expect(looksLikeNewFilePath('')).toBe(false)
  })
})

describe('绑定状态（由 frontmatter 字段计算）', () => {
  it('没有绑定返回 undefined', () => {
    expect(repoBindingState({})).toBeUndefined()
  })
  it('跟随文件 / 草稿 / 文件已有更新 / 文件已不在', () => {
    expect(repoBindingState({ repoPath: 'a.md', repoSeen: 'h1' })).toEqual({ path: 'a.md', draft: false, fileChanged: false, missing: false })
    expect(repoBindingState({ repoPath: 'a.md', repoDraft: true, repoBase: 'h1', repoSeen: 'h1' })).toMatchObject({ draft: true, fileChanged: false, missing: false })
    expect(repoBindingState({ repoPath: 'a.md', repoDraft: true, repoBase: 'h1', repoSeen: 'h2' })).toMatchObject({ draft: true, fileChanged: true, missing: false })
    // 新建文档的草稿：文件本来就不存在，不算「已不在」
    expect(repoBindingState({ repoPath: 'a.md', repoDraft: true, repoBase: '', repoSeen: '' })).toMatchObject({ draft: true, fileChanged: false, missing: false })
    // 新建文档的草稿期间别人先建了这个文件
    expect(repoBindingState({ repoPath: 'a.md', repoDraft: true, repoBase: '', repoSeen: 'h1' })).toMatchObject({ fileChanged: true, missing: false })
    expect(repoBindingState({ repoPath: 'a.md', repoSeen: '' })).toMatchObject({ missing: true })
    expect(repoBindingState({ repoPath: 'a.md', repoDraft: true, repoBase: 'h1', repoSeen: '' })).toMatchObject({ draft: true, missing: true })
    expect(repoStateText({ path: 'a.md', draft: true, fileChanged: true, missing: false })).toBe('草稿，未入库；仓库里的文件已有更新')
    // 文本文件当前不能作为主题显示（含不可见字符 / 超过 1MB）
    expect(repoBindingState({ repoPath: 'a.ts', repoSeen: 'h2', repoTopicProblem: '文件当前不能作为主题显示（x）' })).toEqual({
      path: 'a.ts',
      draft: false,
      fileChanged: false,
      missing: false,
      topicProblem: '文件当前不能作为主题显示（x）'
    })
    expect(repoStateText({ path: 'a.ts', draft: false, fileChanged: false, missing: false, topicProblem: 'p' })).toBe('文件当前不能作为主题显示')
  })
})

describe('@ 文件的路径模糊匹配', () => {
  it('连续命中优先，文件名命中优先于目录命中；不匹配返回 undefined', () => {
    const score = (p: string, q: string): number => fuzzyPathScore(p, q) ?? Number.POSITIVE_INFINITY
    expect(score('docs/plan.md', 'plan')).toBeLessThan(score('plan/readme.md', 'plan'))
    expect(score('docs/plan.md', 'plan')).toBeLessThan(score('docs/p-l-a-n.md', 'plan'))
    expect(fuzzyPathScore('docs/plan.md', 'dpm')).toBeDefined()
    expect(fuzzyPathScore('docs/plan.md', 'xyz')).toBeUndefined()
    expect(fuzzyPathScore('docs/plan.md', 'PLAN')).toBeDefined()
  })
})
