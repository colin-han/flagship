import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { appDocs } from '../../../src/main/search/appDocs'
import { buildMenuTemplate, type MenuHandlers } from '../../../src/main/menuTemplate'
import { settingsFormOf } from '../../../src/renderer/newProjectLogic'
import { COMMANDS } from '../../../src/shared/commandCatalog'
import { PROJECT_SETTING_ITEMS } from '../../../src/shared/projectSettingsCatalog'
import { searchDocs, type SearchDoc, type SearchTab } from '../../../src/shared/search'
import { ITEMS } from '../../../src/shared/settingsCatalog'

const docs = appDocs({ coordinator: false })
const titles = (query: string, tab: SearchTab = 'all', extra: SearchDoc[] = []): string[] => searchDocs([...extra, ...docs], query, tab).groups.flatMap((g) => g.hits.map((h) => h.doc.title ?? ''))
const source = (file: string): string => readFileSync(join(__dirname, '../../../src', file), 'utf8')

describe('⌘P 搜设置和操作', () => {
  it('按名称、说明、同义词和拼音首字母匹配', () => {
    expect(titles('上下文', 'setting')).toContain('模型窗口、context 上限与价格')
    expect(titles('命令行', 'setting')).toContain('命令行工具与外部消息来源')
    expect(titles('memory', 'setting')).toContain('附加提示词（项目约定）')
    expect(titles('停止项目', 'command')[0]).toBe('停止项目')
    expect(titles('tzxm')).toContain('停止项目')
  })

  it('已删除的热更新、主题、发布分支设置（D-151）搜不到', () => {
    for (const label of ['只改前端时热更新', '主题', '发布分支（只读）']) expect(titles(label, 'setting')).not.toContain(label)
    expect(docs.some((d) => ['hotUpdate', 'theme', 'releaseBranch'].includes(d.key))).toBe(false)
  })

  it('没有删除项目的操作；协调者没打开时不列出', () => {
    expect(titles('删除项目', 'command')).toEqual([])
    expect(docs.some((d) => d.kind === 'command' && d.key === 'coordinator')).toBe(false)
    expect(appDocs({ coordinator: true }).some((d) => d.key === 'coordinator')).toBe(true)
  })

  it('结果给出位置，不进最近访问', () => {
    const hit = searchDocs(docs, '发布分支', 'setting').groups[0].hits.find((h) => h.doc.key === 'project:releaseBranch')
    expect(hit?.doc.location).toBe('项目设置 › 基本信息')
    expect(docs.every((d) => d.refs.length === 0)).toBe(true)
  })

  it('新增两类排在原有结果之后', () => {
    const task: SearchDoc = { kind: 'task', key: 'TK-1', label: 'TK-1', num: 1, title: '停止项目', done: false, meta: [], actions: [{ type: 'detail', label: '打开', target: 'TK-1' }], refs: ['TK-1'] }
    expect(searchDocs([...docs, task], '停止项目', 'all').groups[0].kind).toBe('task')
  })
})

describe('守护：新增设置项和菜单操作要进入搜索', () => {
  it('全局设置页上的每一项都在清单里', () => {
    const known = new Set([...ITEMS.map((i) => i.id), 'modelProviders'])
    const used = [...source('renderer/components/SettingsPanel.tsx').matchAll(/(?:<Field id|<Check id|data-setting-id|show\()=?\(?['"]([\w.]+)['"]/g)].map((m) => m[1])
    expect(used.length).toBeGreaterThan(20)
    expect(used.filter((id) => !known.has(id))).toEqual([])
  })

  it('项目设置的每个表单字段都在清单里，页面上的定位点与清单一致', () => {
    const fields = Object.keys(settingsFormOf({ slug: 'demo', name: 'Demo', repoPath: '/repo', mainBranch: 'main', goal: '', sessions: [] } as unknown as Parameters<typeof settingsFormOf>[0]))
    const listed: string[] = PROJECT_SETTING_ITEMS.flatMap((i) => [...i.fields])
    expect(fields.filter((f) => !listed.includes(f))).toEqual([])
    const page = source('renderer/components/ProjectSettings.tsx')
    // 全量测试的控件和定位点在合并检查的编辑器里
    const marked = [...`${page}${source('renderer/components/MergeChecksEditor.tsx')}`.matchAll(/data-setting-id="(\w+)"/g)].map((m) => m[1])
    expect([...marked].sort()).toEqual(PROJECT_SETTING_ITEMS.map((i) => i.id).sort())
    // 带 name / 勾选框的控件都要落在某个定位点上：控件引用的表单字段必须是清单里的
    const edited = [...page.matchAll(/patch\(\{ (\w+):/g)].map((m) => m[1])
    expect(edited.filter((f) => !listed.includes(f))).toEqual([])
  })

  it('应用菜单里的每个操作都能搜到', () => {
    const noop = (): void => undefined
    const handlers = new Proxy({}, { get: () => noop }) as MenuHandlers
    const labels = buildMenuTemplate(handlers, true)
      .flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : []))
      .filter((i) => i.click && i.visible !== false)
      .map((i) => (i.label ?? '').replace(/…$/, ''))
    const known = new Set<string>(COMMANDS.map((c) => c.label))
    expect(labels.filter((l) => !known.has(l))).toEqual([])
  })
})
