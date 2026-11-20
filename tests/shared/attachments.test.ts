import { describe, expect, it } from 'vitest'
import {
  ALLOWED_IMAGE_MIME,
  attachmentSection,
  classifyImageSrc,
  extOfMime,
  imageMarkdown,
  imagePlaceholder,
  MAX_ATTACHMENT_BYTES,
  mimeOfPath,
  validateAgentImage,
  validateAttachment
} from '../../src/shared/attachments'

describe('validateAttachment：文件类型与大小', () => {
  it('png / jpeg / gif / webp 且不超过 10MB 通过', () => {
    for (const mime of ALLOWED_IMAGE_MIME) expect(validateAttachment(mime, 1024)).toBeNull()
    expect(validateAttachment('image/png', MAX_ATTACHMENT_BYTES)).toBeNull()
  })
  it('其他类型被拒绝，并说明支持哪些', () => {
    expect(validateAttachment('image/svg+xml', 10)).toContain('不支持的图片类型')
    expect(validateAttachment('application/pdf', 10)).toContain('png / jpeg / gif / webp')
    expect(validateAttachment('', 10)).toContain('（未知）')
  })
  it('超过 10MB 或为空被拒绝', () => {
    expect(validateAttachment('image/png', MAX_ATTACHMENT_BYTES + 1)).toContain('超过 10MB')
    expect(validateAttachment('image/png', 0)).toContain('为空')
    expect(validateAttachment('image/png', Number.NaN)).toContain('为空')
  })
})

describe('扩展名与 MIME', () => {
  it('extOfMime / mimeOfPath 互相对应；非图片扩展名为 undefined', () => {
    expect(extOfMime('image/jpeg')).toBe('jpg')
    expect(extOfMime('text/plain')).toBeUndefined()
    expect(mimeOfPath('/a/b/shot.PNG')).toBe('image/png')
    expect(mimeOfPath('/a/b/p.jpeg')).toBe('image/jpeg')
    expect(mimeOfPath('/a/b/p.jpg')).toBe('image/jpeg')
    expect(mimeOfPath('/a/b/notes.txt')).toBeUndefined()
    expect(mimeOfPath('/a/b/noext')).toBeUndefined()
  })
})

describe('attachmentSection：注入文本格式', () => {
  it('没有附件为空串；有附件时在正文后追加「附件：」小节，一行一张', () => {
    expect(attachmentSection(undefined)).toBe('')
    expect(attachmentSection([])).toBe('')
    expect(attachmentSection([{ n: 1, path: '/d/a.png', mime: 'image/png' }, { n: 3, path: '/d/b.jpg', mime: 'image/jpeg' }])).toBe('\n\n附件：\n[Image #1] /d/a.png\n[Image #3] /d/b.jpg')
    expect(imagePlaceholder(2)).toBe('[Image #2]')
  })
})

describe('agent 附图与正文图片白名单（TK-225）', () => {
  it('validateAgentImage：绝对路径、允许的扩展名（含 svg）、大小', () => {
    expect(validateAgentImage('/a/b.png', 10)).toBeNull()
    expect(validateAgentImage('/a/b.SVG', 10)).toBeNull()
    expect(validateAgentImage('a/b.png', 10)).toContain('绝对路径')
    expect(validateAgentImage('/a/b.bmp', 10)).toContain('不支持')
    expect(validateAgentImage('/a/b.png', 0)).toContain('为空')
    expect(validateAgentImage('/a/b.png', 10 * 1024 * 1024 + 1)).toContain('10MB')
  })
  it('classifyImageSrc：只放行 attachments/<文件名> 与 file://；外链 / 穿越 / 其他路径一律 blocked', () => {
    expect(classifyImageSrc('attachments/x.png')).toEqual({ kind: 'attachment', path: 'attachments/x.png' })
    expect(classifyImageSrc('attachments/x.svg')).toEqual({ kind: 'attachment', path: 'attachments/x.svg' })
    expect(classifyImageSrc('file:///abs/a.png')).toEqual({ kind: 'file', path: '/abs/a.png' })
    for (const bad of ['https://evil.com/a.png', 'http://a/b.png', '/etc/passwd.png', 'attachments/../a.png', 'attachments/sub/a.png', 'attachments/a.txt', 'attachments/', '../attachments/a.png', 'data:image/png;base64,AAAA', '']) {
      expect(classifyImageSrc(bad).kind).toBe('blocked')
    }
    expect(classifyImageSrc(undefined)).toEqual({ kind: 'blocked', src: '' })
  })
  it('imageMarkdown：每张一行', () => {
    expect(imageMarkdown(['a.png', 'b.svg'])).toBe('![图 1](attachments/a.png)\n![图 2](attachments/b.svg)')
  })
})
