/** 滚到设置项并短暂高亮；找不到返回 false。 */
export function flashSetting(root: ParentNode | null, id: string): boolean {
  const el = root?.querySelector<HTMLElement>(`[data-setting-id="${id}"]`)
  if (!el) return false
  el.scrollIntoView?.({ block: 'center' })
  el.classList.add('settings-flash')
  window.setTimeout(() => el.classList.remove('settings-flash'), 1800)
  return true
}
