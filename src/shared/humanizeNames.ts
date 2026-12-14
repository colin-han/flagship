/**
 * 面向用户的系统文案：会话名 / 内部角色名 / 编号 → 当前显示名（TK-446）。
 * 只在渲染 / 发出时替换，不改历史数据；改名后历史文案也按当前显示名显示。
 * 主进程（系统通知）与渲染进程（时间线、任务详情）共用。
 */

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * @param names 完整会话名 / 内部角色名（`worker-1`、`w-3`）→ 显示名；没有显示名的会话不要放进来（文案保持原样）
 * @param displayOfRef `W-n` / `M-n` / `S-n` → 显示名，查不到返回 undefined
 * `@` 开头的提及（`@W-1`）不处理，交给 decorateMentions。
 */
export function humanizeNames(text: string, names: ReadonlyMap<string, string>, displayOfRef: (id: string) => string | undefined): string {
  let out = text
  if (names.size > 0) {
    const keys = [...names.keys()].sort((a, b) => b.length - a.length)
    const re = new RegExp(`(?<![\\w-])(${keys.map(escapeRe).join('|')})(?![\\w-])`, 'g')
    out = out.replace(re, (m) => names.get(m) ?? m)
  }
  return out.replace(/(?<![@\w-])([WMS]-\d+)(?![\w-])/g, (m) => displayOfRef(m.toUpperCase()) ?? m)
}
