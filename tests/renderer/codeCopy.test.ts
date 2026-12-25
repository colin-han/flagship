import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Markdown } from '../../src/renderer/components/Markdown'

/** 复制按钮换成记录器：这里只核对每个代码块交给它的原文。 */
const copied: string[] = []
vi.mock('../../src/renderer/components/CopyButton', () => ({
  CopyButton: ({ text }: { text: string }) => {
    copied.push(text)
    return null
  }
}))

const sources = (markdown: string): string[] => {
  copied.length = 0
  renderToStaticMarkup(createElement(Markdown, { children: markdown }))
  return [...copied]
}

describe('代码块复制内容（TK-569）', () => {
  beforeEach(() => {
    copied.length = 0
  })

  it('有语言名：不含围栏和语言名，末尾不多出换行', () => {
    expect(sources('```ts\nconst a = 1\n```')).toEqual(['const a = 1'])
  })

  it('没有语言名、单行', () => {
    expect(sources('```\nls -la\n```')).toEqual(['ls -la'])
  })

  it('保留缩进、空行与特殊字符', () => {
    const code = 'function f() {\n\n\tif (a < b && c > "d") {\n    return `x`\n  }\n}'
    expect(sources(`~~~js\n${code}\n~~~`)).toEqual([code])
  })

  it('缩进式代码块', () => {
    expect(sources('    a\n      b')).toEqual(['a\n  b'])
  })

  it('列表和引用里的代码块：去掉外层的缩进与引用符', () => {
    expect(sources('- 第一步\n\n  ```sh\n  cd a\n    ls\n  ```\n\n> ```\n> x = 1\n>\n> y = 2\n> ```')).toEqual(['cd a\n  ls', 'x = 1\n\ny = 2'])
  })

  it('行内代码没有按钮', () => {
    expect(sources('运行 `yarn test` 即可')).toEqual([])
  })
})
