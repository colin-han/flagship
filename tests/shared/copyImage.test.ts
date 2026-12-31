import { describe, expect, it } from 'vitest'
import { copyImageScale, isCopyablePng, MAX_COPY_IMAGE_PIXELS, MAX_COPY_IMAGE_SIDE } from '../../src/shared/copyImage'

/** 复制图片（TK-738）：主进程只收限定大小内的 PNG；大图等比缩小。 */

const png = (width: number, height: number): Uint8Array => {
  const data = Buffer.alloc(32)
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  data.writeUInt32BE(width, 16)
  data.writeUInt32BE(height, 20)
  return data
}

describe('只允许写图片', () => {
  it('PNG 且大小合适', () => expect(isCopyablePng(png(800, 600))).toBe(true))
  it.each([
    ['不是 PNG', Buffer.from('plain text that is long enough to pass the length check')],
    ['太短', png(1, 1).slice(0, 10)],
    ['宽为 0', png(0, 10)],
    ['边太长', png(MAX_COPY_IMAGE_SIDE + 1, 10)],
    ['像素太多', png(MAX_COPY_IMAGE_SIDE, MAX_COPY_IMAGE_SIDE)]
  ])('%s', (_name, data) => expect(isCopyablePng(data)).toBe(false))
})

describe('导出倍数', () => {
  it('一般的图 2 倍', () => expect(copyImageScale(800, 600)).toBe(2))
  it.each([[20_000, 300], [300, 20_000], [6000, 6000]])('%d × %d 等比缩小到限制内', (w, h) => {
    const s = copyImageScale(w, h)
    expect(Math.floor(w * s)).toBeLessThanOrEqual(MAX_COPY_IMAGE_SIDE)
    expect(Math.floor(h * s)).toBeLessThanOrEqual(MAX_COPY_IMAGE_SIDE)
    expect(Math.floor(w * s) * Math.floor(h * s)).toBeLessThanOrEqual(MAX_COPY_IMAGE_PIXELS)
  })
})
