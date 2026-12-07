import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mermaidSourceOf, mermaidTheme, removeMermaidResidue, renderDiagram, type MermaidLike, type ResidueDocument } from '../../src/renderer/mermaidLogic'
import { Markdown } from '../../src/renderer/components/Markdown'

const fake = (render: MermaidLike['render'], inits: Array<Record<string, unknown>> = []): (() => Promise<MermaidLike>) => async () => ({ initialize: (c) => void inits.push(c), render })

describe('renderDiagram（TK-225）', () => {
  it('成功返回 svg；初始化固定 securityLevel strict 并跟随明暗主题', async () => {
    const inits: Array<Record<string, unknown>> = []
    const r = await renderDiagram('graph TD; A-->B', fake(async () => ({ svg: '<svg/>' }), inits), { id: 'x', prefersDark: true })
    expect(r).toEqual({ ok: true, svg: '<svg/>' })
    expect(inits[0]).toMatchObject({ securityLevel: 'strict', theme: 'dark', startOnLoad: false })
    await renderDiagram('x', fake(async () => ({ svg: '' }), inits), { id: 'y', prefersDark: false })
    expect(inits[1]).toMatchObject({ theme: 'default' })
    expect(mermaidTheme(true)).toBe('dark')
  })
  it('语法错误 / 加载失败：返回 error，不抛出（界面回退显示源码）', async () => {
    expect(await renderDiagram('bad', fake(async () => Promise.reject(new Error('Parse error on line 1'))), { id: 'x', prefersDark: true })).toEqual({ ok: false, error: 'Parse error on line 1' })
    expect(await renderDiagram('x', () => Promise.reject(new Error('chunk 加载失败')), { id: 'x', prefersDark: true })).toEqual({ ok: false, error: 'chunk 加载失败' })
  })
  it('render 失败：初始化关闭错误图渲染，并清掉 body 上残留的临时节点（TK-433）', async () => {
    const inits: Array<Record<string, unknown>> = []
    const nodes = new Map<string, { removed: boolean; remove(): void }>()
    const doc: ResidueDocument = {
      getElementById: (id) => nodes.get(id) ?? null,
    }
    const residue = (id: string): void => void nodes.set(id, { removed: false, remove() { this.removed = true } })
    const r = await renderDiagram(
      'bad',
      fake(async () => {
        residue('x')
        residue('dx')
        throw new Error('Syntax error in text')
      }, inits),
      { id: 'x', prefersDark: false, doc },
    )
    expect(r).toEqual({ ok: false, error: 'Syntax error in text' })
    expect(inits[0]).toMatchObject({ suppressErrorRendering: true })
    expect(nodes.get('x')?.removed).toBe(true)
    expect(nodes.get('dx')?.removed).toBe(true)
  })
  it('没有残留节点或没有 document 时不报错', () => {
    expect(() => removeMermaidResidue('x', { getElementById: () => null })).not.toThrow()
    expect(() => removeMermaidResidue('x', undefined)).not.toThrow()
  })
})

describe('mermaidSourceOf', () => {
  const pre = (cls: string[] | undefined, text: string): unknown => ({ tagName: 'pre', children: [{ tagName: 'code', properties: cls ? { className: cls } : {}, children: [{ type: 'text', value: text }] }] })
  it('只认 language-mermaid 的围栏代码块，去掉末尾换行', () => {
    expect(mermaidSourceOf(pre(['language-mermaid'], 'graph TD\n  A-->B\n'))).toBe('graph TD\n  A-->B')
    expect(mermaidSourceOf(pre(['language-ts'], 'x'))).toBeUndefined()
    expect(mermaidSourceOf(pre(undefined, 'x'))).toBeUndefined()
    expect(mermaidSourceOf(undefined)).toBeUndefined()
  })
})

describe('Markdown 图片白名单与 mermaid 渲染', () => {
  const html = (md: string): string => renderToStaticMarkup(createElement(Markdown, null, md))
  it('外链 / 其他路径不加载，显示“图片不可用”', () => {
    const h = html('![x](https://evil.com/a.png)\n\n![y](/etc/passwd.png)\n\n![z](attachments/../a.png)')
    expect((h.match(/图片不可用/g) ?? []).length).toBe(3)
    expect(h).not.toContain('<img')
  })
  it('attachments/ 引用交给 InlineImage（读取前占位，不直接输出外部 src）；mermaid 围栏变成渲染块，普通代码块不变', () => {
    const h = html('![图 1](attachments/a.png)\n\n```mermaid\ngraph TD; A-->B\n```\n\n```ts\nconst a = 1\n```')
    expect(h).not.toContain('src="attachments/')
    expect(h).toContain('图渲染中')
    expect(h).toContain('const a = 1')
  })
})
