/** 左上角项目名的字号档位（TK-416）：默认 15px，放不下时逐级缩小，最小 12px。 */
export const PROJECT_NAME_FONT_SIZES: readonly number[] = [15, 14, 13, 12]

/**
 * 从大到小挑第一个放得下的字号；全部放不下时返回最小档（之后由省略号截断）。
 * `fits(px)` 由调用方在该字号下测量（如 scrollWidth <= clientWidth）。
 */
export function pickFitFontSize(fits: (px: number) => boolean, sizes: readonly number[] = PROJECT_NAME_FONT_SIZES): number {
  const smallest = sizes[sizes.length - 1] ?? 12
  for (const px of sizes) {
    if (fits(px)) return px
  }
  return smallest
}
