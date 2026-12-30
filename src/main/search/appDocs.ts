import { COMMANDS, commandKeys } from '../../shared/commandCatalog'
import { PROJECT_SETTING_ITEMS, PROJECT_SETTINGS_SECTIONS } from '../../shared/projectSettingsCatalog'
import type { SearchDoc } from '../../shared/search'
import { ITEMS, pageLabel } from '../../shared/settingsCatalog'
import { initialsOf } from './searchDocs'

/**
 * ⌘P 的「设置」和「操作」两类结果：直接取自设置清单与操作清单。只含名称、说明和位置，不含任何设置的值。
 */

const keywordsOf = (hint: string, words: readonly string[]): string => [hint, ...words, ...words.map(initialsOf)].join('\n')

function settingDoc(target: string, label: string, location: string, hint: string, words: readonly string[]): SearchDoc {
  return {
    kind: 'setting',
    key: target,
    label: '设置',
    title: label,
    titleInitials: initialsOf(label),
    keywords: keywordsOf(hint, words),
    location,
    done: false,
    meta: [`位置：${location}`, ...(hint ? [hint] : [])],
    actions: [{ type: 'setting', label: '打开', target }],
    refs: []
  }
}

// 同等匹配时项目设置排在前面（全局设置里还留着「发布分支」这类只读旧项）
const settingDocs: () => SearchDoc[] = () => [
  ...PROJECT_SETTING_ITEMS.map((i) => settingDoc(`project:${i.id}`, i.label, `项目设置 › ${PROJECT_SETTINGS_SECTIONS.find((s) => s.id === i.section)?.title ?? i.section}`, i.hint, i.words)),
  ...ITEMS.map((i) => settingDoc(`global:${i.id}`, i.label, `全局设置 › ${pageLabel(i)}`, i.hint ?? '', [...i.keys, ...(i.words ?? [])]))
]

export interface CommandContext {
  /** 协调者开关 */
  coordinator: boolean
}

function commandDocs(ctx: CommandContext): SearchDoc[] {
  return COMMANDS.filter((c) => c.id !== 'coordinator' || ctx.coordinator).map((c) => {
    const keys = commandKeys(c)
    return {
      kind: 'command',
      key: c.id,
      label: '操作',
      title: c.label,
      titleInitials: initialsOf(c.label),
      keywords: keywordsOf(c.desc, c.words),
      ...(keys ? { location: keys } : {}),
      done: false,
      meta: [c.desc, ...(keys ? [`快捷键：${keys}`] : [])],
      actions: [{ type: 'command', label: '执行', target: c.id }],
      refs: []
    }
  })
}

export const appDocs = (ctx: CommandContext): SearchDoc[] => [...settingDocs(), ...commandDocs(ctx)]
