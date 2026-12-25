import { describe, expect, it } from 'vitest'
import { appendForm, assembleAnswer, copyableBody, type FormQuestion } from '@flagship/board-core'
import { htmlToText } from '../../src/shared/htmlText'
import { eventCopyMarkdown } from '../../src/renderer/messageMenu'

const questions: FormQuestion[] = [{ id: 'q1', prompt: '用哪种颜色？', type: 'single', options: ['红', '蓝'], recommended: [1] }]

describe('讨论内容的复制（TK-569）', () => {
  it('markdown：原文保留格式，图片保持引用写法', () => {
    const md = '## 标题\n\n    缩进代码\n\n- a\n- b\n\n![图 1](attachments/a.png)'
    expect(copyableBody(md)).toBe(md)
    expect(copyableBody(`\n\n${md}\n\n`)).toBe(md)
    expect(copyableBody('    开头就是缩进代码\n')).toBe('    开头就是缩进代码')
  })

  it('选择题：有题目和选项，没有隐藏标记和 JSON', () => {
    const out = copyableBody(appendForm('先看背景。', questions))
    expect(out).toBe('先看背景。\n\n**1. 用哪种颜色？**\n\n1. 红\n2. 蓝（建议）')
    expect(out).not.toContain('flagship-form')
  })

  it('答复：保留所选答案和补充，没有隐藏标记', () => {
    const out = copyableBody(assembleAnswer('entry-0', questions, { q1: { picked: [1], text: '' } }, '尽快'))
    expect(out).toBe('1. 用哪种颜色？：选 B（蓝）\n\n补充：尽快')
  })
})

describe('html 主题复制页面文字（TK-569）', () => {
  it('不含标签、脚本、样式、注释和 head', () => {
    const html = '<!doctype html><html><head><title>标题栏</title><style>p{color:red}</style></head><body><!-- 注释 --><h1>方案</h1><p data-x="a>b">第一段 <b>加粗</b></p><script>const x = "<p>不要</p>"</script><ul><li>甲</li><li>乙</li></ul></body></html>'
    expect(htmlToText(html)).toBe('方案\n第一段 加粗\n甲\n乙')
  })

  it('实体解码；源码里的缩进换行不带出；pre 原样；表格按单元格分隔', () => {
    const html = '<div>\n    a &lt; b &amp;&amp;\n    c &#20013; &#x6587;&nbsp;!\n</div>\n<pre>x\n  y</pre><table><tr><td>k</td><td>v</td></tr></table>'
    expect(htmlToText(html)).toBe('a < b && c 中 文 !\nx\n  y\nk\tv')
  })
})

describe('时间线消息的复制内容（TK-569）', () => {
  it.each(['user_input', 'message_to_user', 'post_to_user', 'question_to_user'] as const)('%s 有内容', (kind) => {
    expect(eventCopyMarkdown({ kind, text: '**你好**\n\n第二段' })).toBe('**你好**\n\n第二段')
  })

  it('含选择题时去掉隐藏标记', () => {
    expect(eventCopyMarkdown({ kind: 'message_to_user', text: appendForm('问一下', questions) })).not.toContain('flagship-form')
  })

  it.each(['dispatch', 'merge_result', 'session_start', 'notice', 'error', 'routed', 'cross_project'])('状态事件 %s 没有按钮', (kind) => {
    expect(eventCopyMarkdown({ kind: kind as never, text: '状态' })).toBeUndefined()
  })
})
