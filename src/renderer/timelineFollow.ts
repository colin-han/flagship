/**
 * 时间线「贴底自动滚动」与「右键菜单」的协同（本机看板 TK-35）。
 *
 * 问题：贴底状态下每来一条新事件就自动滚到底（MainEntry 的贴底 effect），
 * 而 PopMenu 在 document 捕获阶段监听 scroll、一有滚动就关闭菜单——团队活跃时
 * 右键菜单刚弹出就被程序触发的滚动关掉，点不到菜单项。
 *
 * 方式：两层。① 从**源头**阻止程序滚动——菜单打开期间自动贴底暂停（新事件照常渲染，
 * 只是不自动滚）；菜单关闭后按贴底状态补一次「滚到最新」。② PopMenu 的「滚动关闭」
 * 改为监听 wheel（本机看板 TK-53）：scroll 区分不了用户滚动与程序性滚动（贴底闸门
 * 只挡得住主动赋值 scrollTop，滚动锚定 / 内容增减后的 scrollTop clamp 仍会发 scroll、
 * 把刚打开的菜单关掉）；wheel 只来自真实的滚轮 / 触控板输入。
 * 菜单跟随所在行：打开时记下相对行的偏移，菜单打开期间逐帧按行的当前位置
 * 重算锚点（行被卸载时菜单随行一起卸载）。
 */

/** 贴底自动滚动的暂停闸门：菜单打开期间阻止程序触发的贴底滚动。 */
export interface FollowGate {
  /** 菜单打开：请求暂停自动贴底（可叠加，全部解除才放行） */
  pause(): void
  /**
   * 菜单关闭：解除一次暂停。
   * 返回是否应该补一次「滚到最新」：全部解除（计数归零）且用户此刻仍贴底。
   * 用户在菜单打开期间自己滚动过（scroll 会先关菜单）时贴底状态已被更新，照实返回。
   */
  resume(stickBottom: boolean): boolean
  /** 自动贴底 effect 判断：此刻是否允许程序滚动 */
  allowsScroll(): boolean
  /**
   * 发生滚动后的贴底状态。暂停期间保持原值：此时用户滚不动（滚轮会先关菜单），
   * 滚动来自保持可见行不动的位置修正或内容变矮时的 clamp，不代表用户离开了底部。
   */
  stickAfterScroll(stick: boolean, atBottom: boolean): boolean
}

export function createFollowGate(): FollowGate {
  let count = 0
  return {
    pause: () => {
      count += 1
    },
    resume: (stickBottom: boolean) => {
      if (count === 0) return false // 没有 pause 过：不存在要解除的暂停，也不补滚
      count -= 1
      return count === 0 && stickBottom
    },
    allowsScroll: () => count === 0,
    stickAfterScroll: (stick, atBottom) => (count === 0 ? atBottom : stick)
  }
}

/** 打开菜单时记下的、相对所在行左上角的偏移 */
export interface MenuAnchorOffset {
  dx: number
  dy: number
}

/** 鼠标右键位置换算成相对所在行的偏移（行怎么动，菜单就跟着保持这个相对位置） */
export function anchorOffsetFor(clientX: number, clientY: number, row: { left: number; top: number }): MenuAnchorOffset {
  return { dx: clientX - row.left, dy: clientY - row.top }
}

/**
 * 菜单跟随的一帧：按行的当前位置重算菜单锚点。
 * 位置没变时返回 null（调用方跳过 setState，避免每帧无谓的重渲染）。
 */
export function tickMenuAnchor(
  offset: MenuAnchorOffset,
  row: { left: number; top: number },
  prev: { x: number; y: number } | null
): { x: number; y: number } | null {
  const next = { x: row.left + offset.dx, y: row.top + offset.dy }
  if (prev && prev.x === next.x && prev.y === next.y) return null
  return next
}
