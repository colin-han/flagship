/** 复制图片到剪贴板（TK-738）：只收 PNG，限制大小与像素。 */
export const MAX_COPY_IMAGE_BYTES = 40 * 1024 * 1024
export const MAX_COPY_IMAGE_SIDE = 8192
export const MAX_COPY_IMAGE_PIXELS = 16_000_000

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** 文件头是 PNG，且宽高在限制内。 */
export function isCopyablePng(data: Uint8Array): boolean {
  if (data.length < 24 || data.length > MAX_COPY_IMAGE_BYTES || !PNG_HEAD.every((b, i) => data[i] === b)) return false
  const u32 = (at: number): number => ((data[at] << 24) | (data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3]) >>> 0
  const [width, height] = [u32(16), u32(20)]
  return width > 0 && height > 0 && width <= MAX_COPY_IMAGE_SIDE && height <= MAX_COPY_IMAGE_SIDE && width * height <= MAX_COPY_IMAGE_PIXELS
}

/** 导出倍数：2 倍清晰度；太大的图等比缩小到限制内。width / height 含留边。 */
export function copyImageScale(width: number, height: number): number {
  return Math.min(2, MAX_COPY_IMAGE_SIDE / Math.max(width, height), Math.sqrt(MAX_COPY_IMAGE_PIXELS / (width * height)))
}
