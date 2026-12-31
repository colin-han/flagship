/** 滚到设置项并短暂高亮；找不到返回 false。 */
export function flashSetting(root: ParentNode | null, id: string): boolean {
  const el = root?.querySelector<HTMLElement>(`[data-setting-id="${id}"]`)
  if (!el) return false
  // 收在折叠区里的先展开
  for (let d = el.closest('details'); d; d = d.parentElement?.closest('details') ?? null) d.open = true
  el.scrollIntoView?.({ block: 'center' })
  el.classList.add('settings-flash')
  window.setTimeout(() => el.classList.remove('settings-flash'), 1800)
  return true
}
