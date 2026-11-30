import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scanArtifacts } from '../../../src/main/artifacts/scan'

let root: string
const put = async (p: string, content = ''): Promise<void> => {
  await mkdir(dirname(join(root, p)), { recursive: true })
  await writeFile(join(root, p), content)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'artifact-scan-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('文档识别（TK-339）', () => {
  it('单文件、文件夹文档、多 md 文件夹递归、讨论文件排除、隐藏文件忽略', async () => {
    await put('top.md', '# 顶层文档')
    await put('top.discussion.json', '{}')
    await put('report/index.html', '<title>周报</title>')
    await put('report/app.js', '')
    await put('report/img/a.png', '')
    await put('report/index.discussion.json', '{}')
    await put('notes/a.md', '没有标题')
    await put('notes/b.md', '# B')
    await put('notes/deep/only.md', '# 深层单文件')
    await put('notes/deep/pic.png', '')
    await put('.hidden/x.md', '# 隐藏')
    await put('node_modules/y.md', '# 依赖')
    await put('empty/readme.txt', '')
    const docs = await scanArtifacts(root)
    expect(docs.map((d) => [d.id, d.folder, d.main, d.title, d.discussion])).toEqual([
      ['notes/a.md', false, 'notes/a.md', 'a', 'notes/a.discussion.json'],
      ['notes/b.md', false, 'notes/b.md', 'B', 'notes/b.discussion.json'],
      ['notes/deep', true, 'notes/deep/only.md', '深层单文件', 'notes/deep/only.discussion.json'],
      ['report', true, 'report/index.html', '周报', 'report/index.discussion.json'],
      ['top.md', false, 'top.md', '顶层文档', 'top.discussion.json']
    ])
  })

  it('文件夹里只有一个 md（没有其他资源）也算文件夹文档；加上讨论文件后 id 不变', async () => {
    await put('guide/intro.md', '# 入门')
    expect((await scanArtifacts(root)).map((d) => d.id)).toEqual(['guide'])
    await put('guide/intro.discussion.json', '{}')
    expect((await scanArtifacts(root)).map((d) => d.id)).toEqual(['guide'])
  })

  it('目录不存在时返回空', async () => {
    expect(await scanArtifacts(join(root, 'nope'))).toEqual([])
  })
})
