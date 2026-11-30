import { describe, expect, it } from 'vitest'
import { applySkill, filterSkills, skillTrigger, skillWatermark, type SkillEntry } from '../../src/shared/skills'

const S = (name: string, description = '', argumentHint?: string): SkillEntry => ({ name, description, source: '项目', ...(argumentHint ? { argumentHint } : {}) })
const LIST = [S('review', '代码审查', '[PR 号]'), S('deploy', '部署到环境'), S('sp:brainstorm', '头脑风暴'), S('preview', '预览')]

describe('skillTrigger', () => {
  it('输入框开头或行首的 / 触发，其后到光标不含空白', () => {
    expect(skillTrigger('/', 1)).toEqual({ start: 0, query: '' })
    expect(skillTrigger('/rev', 4)).toEqual({ start: 0, query: 'rev' })
    expect(skillTrigger('第一行\n/de', 7)).toEqual({ start: 4, query: 'de' })
    expect(skillTrigger('/sp:br', 6)).toEqual({ start: 0, query: 'sp:br' })
  })
  it('行中的 / 、已有空格、路径样式都不触发', () => {
    expect(skillTrigger('看下 /rev', 7)).toBeNull()
    expect(skillTrigger('/review 123', 11)).toBeNull()
    expect(skillTrigger('src/a', 5)).toBeNull()
    expect(skillTrigger('/a/b', 4)).toBeNull()
  })
})

describe('filterSkills', () => {
  it('空查询返回全部；名字前缀匹配排最前，其次 skill 部分前缀、名字包含、描述包含', () => {
    expect(filterSkills(LIST, '')).toHaveLength(4)
    expect(filterSkills(LIST, 'rev').map((s) => s.name)).toEqual(['review', 'preview'])
    expect(filterSkills(LIST, 'brain').map((s) => s.name)).toEqual(['sp:brainstorm'])
    expect(filterSkills(LIST, '部署').map((s) => s.name)).toEqual(['deploy'])
    expect(filterSkills(LIST, 'zzz')).toEqual([])
  })
})

describe('applySkill / skillWatermark', () => {
  it('补全为 /名字 并把光标放在空格后；保留光标后的文本', () => {
    const t = skillTrigger('/re', 3)!
    expect(applySkill('/re', 3, t, 'review')).toEqual({ text: '/review ', caret: 8 })
  })
  it('水印：补全后参数还没输入时显示 argument-hint（没有则用描述）；开始输入参数后消失', () => {
    expect(skillWatermark('/review ', LIST)).toBe('[PR 号]')
    expect(skillWatermark('/deploy ', LIST)).toBe('部署到环境')
    expect(skillWatermark('/review 12', LIST)).toBeNull()
    expect(skillWatermark('/review', LIST)).toBeNull()
    expect(skillWatermark('/unknown ', LIST)).toBeNull()
    expect(skillWatermark('hello /review ', LIST)).toBeNull()
  })
})
