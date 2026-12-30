/**
 * 焦点被快捷键 / 命令移走（移到主入口、详情面板或终端）时通知协调者浮动窗口自动关闭（TK-650）。
 * 统一由这里发出：用户打开详情（store.openDetail）、⌘E / ⌥⌘←/→ 等焦点移动、⌘P 选终端都调用它；
 * 程序自动打开或刷新详情用 openDetailSilently，不调用。协调者 store 载入时登记关闭动作（见 coordinatorStore.ts）。
 */

let handler: () => void = () => undefined

/** 登记「焦点移走」时要做的事（协调者 store 登记为关闭浮动窗口，不抢焦点）。 */
export function setFocusLeaveHandler(fn: () => void): void {
  handler = fn
}

/** 焦点已经被用户的快捷键 / 命令移走。 */
export function focusLeaves(): void {
  handler()
}
