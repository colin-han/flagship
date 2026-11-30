import { describe, expect, it } from 'vitest'
import type { ArtifactListItem, ArtifactSearchHit } from '../../src/shared/artifacts'
import { itemsFromHits, renameProblem, resolveRelativeImage } from '../../src/renderer/artifactLogic'
import { objectCandidates } from '../../src/renderer/mentionLogic'

const doc = (id: string, over: Partial<ArtifactListItem> = {}): ArtifactListItem =>
  ({ id, title: id, kind: 'md', folder: false, main: id, discussion: `${id}.discussion.json`, mtime: 1, pinned: false, pending: 0, ...over }) as ArtifactListItem

const BASE = 'flagship-artifact://proj/ZGVzaWduL2luZGV4Lm1k/'

describe('resolveRelativeImage', () => {
  it('相对路径解析到预览协议', () => {
    expect(resolveRelativeImage(BASE, 'img/a.png')).toBe(`${BASE}img/a.png`)
  })
  it('绝对路径 / 外链 / 越界 / 非预览基准一律拒绝', () => {
    expect(resolveRelativeImage(BASE, '/etc/passwd')).toBeUndefined()
    expect(resolveRelativeImage(BASE, 'https://x/y.png')).toBeUndefined()
    expect(resolveRelativeImage(BASE, '//x/y.png')).toBeUndefined()
    expect(resolveRelativeImage(BASE, '../secret.png')).toBeUndefined()
    expect(resolveRelativeImage(BASE, 'a/%2e%2e/b.png')).toBeUndefined()
    expect(resolveRelativeImage('https://x/', 'a.png')).toBeUndefined()
    expect(resolveRelativeImage(BASE, '')).toBeUndefined()
  })
})

describe('itemsFromHits', () => {
  it('按命中顺序去重，并用最新列表状态覆盖，列表里已没有的丢弃', () => {
    const list = [doc('a.md', { pinned: true }), doc('b.md')]
    const hit = (d: ArtifactListItem): ArtifactSearchHit => ({ doc: d, field: 'title' })
    const r = itemsFromHits([hit(doc('b.md')), hit(doc('a.md')), hit(doc('b.md')), hit(doc('gone.md'))], list)
    expect(r.map((d) => d.id)).toEqual(['b.md', 'a.md'])
    expect(r[1].pinned).toBe(true)
  })
})

describe('renameProblem', () => {
  it('空 / 没变 / 扩展名错误', () => {
    expect(renameProblem(doc('a.md'), ' ')).toMatch('不能为空')
    expect(renameProblem(doc('a.md'), 'a.md')).toMatch('没有变化')
    expect(renameProblem(doc('a.md'), 'a.txt')).toMatch('扩展名')
    expect(renameProblem(doc('a.md'), 'x/b.html')).toBeNull()
    expect(renameProblem(doc('site', { folder: true, kind: 'html' }), 'site2')).toBeNull()
  })
})

describe('@ 文档候选', () => {
  it('文档作为对象候选：Pin 在前，带标题 / 路径', () => {
    const c = objectCandidates({ artifacts: [doc('a.md', { title: '甲', mtime: 5 }), doc('b.md', { title: '乙', mtime: 1, pinned: true })] })
    expect(c.map((x) => [x.kind, x.role, x.title])).toEqual([['artifact', 'b.md', '乙'], ['artifact', 'a.md', '甲']])
  })
})
