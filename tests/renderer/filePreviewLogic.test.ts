import { describe, expect, it } from 'vitest'
import type { FilePreview } from '@shared/fileRefs'
import { canComposePreview, previewBodyKind, previewHint, truncateLines, TEXT_PREVIEW_MAX_LINES } from '../../src/renderer/filePreviewLogic'

const preview = (over: Partial<FilePreview>): FilePreview => ({ path: 'a.txt', size: 10, kind: 'text', ...over })

describe('文件预览显示逻辑（TK-37）', () => {
  it('truncateLines：超过上限先只显示前 N 行，rest 给出剩余行数', () => {
    const text = Array.from({ length: TEXT_PREVIEW_MAX_LINES + 3 }, (_, i) => `L${i + 1}`).join('\n')
    const r = truncateLines(text)
    expect(r.shown.split('\n')).toHaveLength(TEXT_PREVIEW_MAX_LINES)
    expect(r.rest).toBe(3)
    expect(r.shown).not.toContain(`L${TEXT_PREVIEW_MAX_LINES + 1}`)
    // 不超过上限时全量
    expect(truncateLines('a\nb').rest).toBe(0)
    expect(truncateLines('a\nb').shown).toBe('a\nb')
  })

  it('previewBodyKind：按 kind / reason 决定显示模式', () => {
    expect(previewBodyKind(preview({ kind: 'md' }))).toBe('md')
    expect(previewBodyKind(preview({ kind: 'text' }))).toBe('text')
    expect(previewBodyKind(preview({ kind: 'image', imageUrl: 'data:' }))).toBe('image')
    expect(previewBodyKind(preview({ kind: 'binary', reason: '文件含不可见字符，不能预览' }))).toBe('binary')
    expect(previewBodyKind(preview({ kind: 'toolarge', reason: '文件超过 1MB' }))).toBe('toolarge')
    expect(previewBodyKind(preview({ kind: 'html', htmlUrl: 'x' }))).toBe('html')
  })

  it('canComposePreview：binary / toolarge 不能发起讨论（无输入框），其余可以', () => {
    expect(canComposePreview(preview({ kind: 'binary', reason: 'x' }))).toBe(false)
    expect(canComposePreview(preview({ kind: 'toolarge', reason: 'x' }))).toBe(false)
    expect(canComposePreview(preview({ kind: 'text' }))).toBe(true)
    expect(canComposePreview(preview({ kind: 'image', imageUrl: 'data:' }))).toBe(true)
  })

  it('previewHint：已绑定 → 回复；可绑定（md / html / 文本）→ 新建绑定讨论；图片 → 不能绑定', () => {
    expect(previewHint(true, true)).toContain('回复')
    expect(previewHint(false, true)).toContain('新建绑定该文件的讨论')
    expect(previewHint(false, false)).toContain('图片')
    expect(previewHint(false, false)).not.toContain('不能绑定，Enter')
    expect(previewHint(false, false)).toContain('不能绑定')
  })
})
