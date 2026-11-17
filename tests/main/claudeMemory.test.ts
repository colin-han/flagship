import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeMemoryDir, claudeProjectSlug, parseMemoryFile, readClaudeMemoryDir, repoRootFromCommonDir } from '../../src/main/project/claudeMemory'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true })
})
const tmp = async (): Promise<string> => {
  const d = await mkdtemp(path.join(tmpdir(), 'claude-mem-'))
  dirs.push(d)
  return d
}

describe('slug 与目录', () => {
  it('非字母数字字符都换成 -', () => {
    expect(claudeProjectSlug('/Users/x/projects/flagship')).toBe('-Users-x-projects-flagship')
    expect(claudeProjectSlug('/a/b_c.d')).toBe('-a-b-c-d')
  })

  it('主仓库与 worktree 的 git-common-dir 得到同一目录', () => {
    // 主仓库：common dir 就是 <repo>/.git；worktree：也指向 <repo>/.git
    const fromMain = repoRootFromCommonDir('/Users/x/projects/flagship/.git\n')
    const fromWorktree = repoRootFromCommonDir('/Users/x/projects/flagship/.git')
    expect(fromMain).toBe('/Users/x/projects/flagship')
    expect(claudeMemoryDir(fromMain, '/home')).toBe(claudeMemoryDir(fromWorktree, '/home'))
    expect(claudeMemoryDir(fromMain, '/home')).toBe('/home/.claude/projects/-Users-x-projects-flagship/memory')
  })
})

describe('parseMemoryFile', () => {
  it('解析 frontmatter 的 name / description / metadata.type 与正文', () => {
    const r = parseMemoryFile('a.md', '---\nname: my-note\ndescription: "一句话"\nmetadata:\n  type: feedback\n---\n\n正文内容\n')
    expect(r).toEqual({ file: 'a.md', name: 'my-note', description: '一句话', type: 'feedback', body: '正文内容' })
  })

  it('没有 frontmatter：名字取文件名，正文原样', () => {
    expect(parseMemoryFile('x.md', '# 标题\n内容')).toEqual({ file: 'x.md', name: 'x', body: '# 标题\n内容' })
  })
})

describe('readClaudeMemoryDir', () => {
  it('目录不存在：返回空列表不报错', async () => {
    const d = path.join(await tmp(), 'nope')
    expect(await readClaudeMemoryDir(d)).toEqual({ dir: d, files: [] })
  })

  it('读取索引与各条（mtime 倒序），忽略非 md', async () => {
    const d = await tmp()
    await writeFile(path.join(d, 'MEMORY.md'), '- [a](a.md)')
    await writeFile(path.join(d, 'old.md'), '---\nname: old\n---\nO')
    await writeFile(path.join(d, 'new.md'), '---\nname: new\n---\nN')
    await writeFile(path.join(d, 'x.txt'), 'ignore')
    await utimes(path.join(d, 'old.md'), 1000, 1000)
    await utimes(path.join(d, 'new.md'), 2000, 2000)
    const r = await readClaudeMemoryDir(d)
    expect(r.index).toBe('- [a](a.md)')
    expect(r.files.map((f) => f.name)).toEqual(['new', 'old'])
  })
})
