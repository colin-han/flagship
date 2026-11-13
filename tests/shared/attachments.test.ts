import { describe, expect, it } from 'vitest'
import {
  ALLOWED_IMAGE_MIME,
  attachmentSection,
  extOfMime,
  imagePlaceholder,
  MAX_ATTACHMENT_BYTES,
  mimeOfPath,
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
