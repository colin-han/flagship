import { expect, type Locator } from '@playwright/test'

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

const same = (a: Box, b: Box): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

/**
 * 等元素的位置与尺寸稳定后返回 boundingBox（TK-366）：详情抽屉等有滑入 / 过渡动画，
 * 动画没结束就量位置会在高负载下偶发失败。用 expect.poll 连续两次读到相同的 box 才算稳定，不 sleep。
 */
export async function waitForStableBox(locator: Locator, timeout = 15_000): Promise<Box> {
  let prev: Box | undefined
  let stable: Box | undefined
  await expect
    .poll(
      async () => {
        const cur = await locator.boundingBox()
        const ok = cur !== null && prev !== undefined && same(prev, cur)
        prev = cur ?? undefined
        if (ok) stable = cur ?? undefined
        return ok
      },
      { message: '元素位置 / 尺寸一直在变化（动画没有结束？）', timeout, intervals: [50, 100, 100, 200] }
    )
    .toBe(true)
  return stable as Box
}
