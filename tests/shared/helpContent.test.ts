import { describe, expect, it } from 'vitest'
import { FAQ, PROJECT_FLOW_MERMAID, elementIdForAnchor, glossaryElementId, searchHelp } from '../../src/shared/helpContent'
import { GLOSSARY, glossaryEntries } from '../../src/shared/glossary'

describe('帮助面板内容（TK-458）', () => {
  it('流程图覆盖主入口 → triage → architect → 任务 → worker → reviewer → 发布，并标出用户节点', () => {
    for (const s of ['主入口', 'triage', 'architect', '任务', 'worker', 'reviewer', '发布']) expect(PROJECT_FLOW_MERMAID).toContain(s)
    expect(PROJECT_FLOW_MERMAID).toContain(':::user')
  })

  it('FAQ 包含登录、worker 没动、手机远程（可选）、重开欢迎页，id 唯一', () => {
    const ids = FAQ.map((f) => f.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual(expect.arrayContaining(['faq-login', 'faq-worker-idle', 'faq-mobile', 'faq-welcome']))
    expect(FAQ.find((f) => f.id === 'faq-mobile')?.answer).toContain('可选')
    const idle = FAQ.find((f) => f.id === 'faq-worker-idle')?.answer ?? ''
    for (const s of ['运行模式', '档位', '阶段', '挂起']) expect(idle).toContain(s)
  })

  it('空关键字返回全部术语与 FAQ；术语表与 glossary 同源', () => {
    const all = searchHelp('  ')
    expect(all.glossary).toHaveLength(Object.keys(GLOSSARY).length)
    expect(all.glossary.map((e) => e.brief)).toEqual(glossaryEntries().map((e) => e.brief))
    expect(all.faq).toHaveLength(FAQ.length)
  })

  it('搜索匹配名称 / 解释 / FAQ 文本，不区分大小写', () => {
    expect(searchHelp('TRIAGE').glossary.map((e) => e.key)).toContain('mainEntry')
    expect(searchHelp('挂起').glossary.map((e) => e.key)).toContain('blocked')
    expect(searchHelp('中继').faq.map((f) => f.id)).toEqual(['faq-mobile'])
    expect(searchHelp('这个词不存在zzz')).toEqual({ glossary: [], faq: [] })
  })

  it('每个 glossary 锚点都能定位到面板里的元素；FAQ id 也可定位；未知锚点返回 undefined', () => {
    for (const e of glossaryEntries()) if (e.anchor) expect(elementIdForAnchor(e.anchor)).toBeTruthy()
    expect(elementIdForAnchor('faq-login')).toBe('help-faq-login')
    expect(elementIdForAnchor('main-branch')).toBe(glossaryElementId('mainBranch'))
    expect(elementIdForAnchor('nope')).toBeUndefined()
  })
})
