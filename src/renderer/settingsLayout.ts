import { ITEMS, MODELS_TABS, SECTIONS, type ModelsTab, type SectionId, type SettingItem } from '@shared/settingsCatalog'
import { WATCHDOG_FIELDS, type SettingsForm } from './settingsLogic'

export * from '@shared/settingsCatalog'

/** 设置页分区与设置项清单（@shared/settingsCatalog）之上的搜索 / 滚动联动纯函数（TK-199）。不含存储与校验逻辑，那些在 settingsLogic.ts。 */

/** 设置项是否匹配查询：空格分隔的每个词都要出现在 标签 / 说明 / 设置键 / 额外搜索词 里（忽略大小写）。 */
export function itemMatches(item: SettingItem, query: string): boolean {
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t !== '')
  if (tokens.length === 0) return true
  const hay = [item.label, item.hint ?? '', ...item.keys, ...(item.words ?? [])].join('\n').toLowerCase()
  return tokens.every((t) => hay.includes(t))
}

/** 匹配查询的设置项 id 集合（空查询 = 全部）。 */
export function matchItemIds(query: string, items: readonly SettingItem[] = ITEMS): Set<string> {
  return new Set(items.filter((i) => itemMatches(i, query)).map((i) => i.id))
}

/** 含有匹配项的分区（保持原顺序）。 */
export function visibleSections(matched: ReadonlySet<string>, items: readonly SettingItem[] = ITEMS): SectionId[] {
  const has = new Set(items.filter((i) => matched.has(i.id)).map((i) => i.section))
  return SECTIONS.filter((s) => has.has(s.id)).map((s) => s.id)
}

/** 说明较长时界面默认收起成一行。 */
export const isLongHint = (text: string): boolean => text.length > 44

/** 表单里与基线不同的字段（watchdog 展开为 `watchdog.<key>`）；用于底部保存栏的“N 项未保存”。 */
export function dirtyFields(base: SettingsForm, cur: SettingsForm): string[] {
  const out: string[] = []
  for (const k of Object.keys(base) as Array<keyof SettingsForm>) {
    if (k === 'watchdog') {
      for (const w of WATCHDOG_FIELDS) if ((base.watchdog[w.key] ?? '') !== (cur.watchdog[w.key] ?? '')) out.push(`watchdog.${w.key}`)
    } else if (base[k] !== cur[k]) out.push(k)
  }
  return out
}

/** 有未保存改动的分区（用于导航上的小圆点）：按字段 → 设置项 → 分区归属。 */
export function dirtySections(dirty: readonly string[], items: readonly SettingItem[] = ITEMS): Set<SectionId> {
  const out = new Set<SectionId>()
  for (const f of dirty) {
    const it = items.find((i) => i.fields.includes(f))
    if (it) out.add(it.section)
  }
  return out
}

/** 当前窗口记住的设置页（sessionStorage 不可用 / 值不合法时回到第一页）。 */
export const SETTINGS_PAGE_KEY = 'flagship.settings.page'
export function restorePage(read: () => string | null): { section: SectionId; tab: ModelsTab } {
  let raw: string | null
  try {
    raw = read()
  } catch {
    raw = null
  }
  const [sec, tab] = (raw ?? '').split(':')
  const section = SECTIONS.find((s) => s.id === sec)?.id ?? SECTIONS[0].id
  const t = MODELS_TABS.find((x) => x.id === tab)?.id ?? 'provider'
  return { section, tab: t }
}

/** 本页是否有底部保存栏管辖的表单项（如模型页的设置在卡片内保存）。 */
export function pageHasForm(section: SectionId, items: readonly SettingItem[] = ITEMS): boolean {
  return items.some((i) => i.section === section && i.fields.length > 0)
}

/** 保存后需重启 app 才生效的设置项名称（按补丁里的顶层键，经清单换成标签，去重）。 */
export function restartNeeded(keys: readonly string[], effects: Readonly<Record<string, string>>, items: readonly SettingItem[] = ITEMS): string[] {
  const labels = keys.filter((k) => effects[k] === 'restart-app').map((k) => items.find((i) => i.keys.includes(k) && i.fields.length > 0)?.label ?? k)
  return [...new Set(labels)]
}

/** 进入设置页时指定落在哪一页（跨页跳转用，如项目设置 → 全局设置的模型页）。 */
export const gotoSettingsPage = (section: SectionId, tab?: ModelsTab): string => (tab ? `${section}:${tab}` : section)

/** 项目设置页的入口分区（从全局设置跳来时用；读取后清除）。 */
export const PROJECT_SETTINGS_ENTRY_KEY = 'flagship.projectSettings.entry'
