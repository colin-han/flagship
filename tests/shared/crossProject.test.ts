import { describe, expect, it } from 'vitest'
import { findCrossProject, normalizeKeywords, parseKeywordText, termsOfProject, textHasTerm, type ProjectTerms } from '../../src/shared/crossProject'

const proj = (slug: string, name: string, keywords: string[] = []): ProjectTerms => ({ slug, name, terms: termsOfProject({ slug, name, keywords }) })
const flagship = proj('flagship', 'Flagship')
const lupin = proj('lupin', 'Lupin', ['卡片', '停靠'])

describe('termsOfProject / 关键词规整', () => {
  it('名称 + slug + keywords，去空、大小写不敏感去重', () => {
    expect(termsOfProject({ slug: 'lupin', name: 'Lupin', keywords: [' 卡片 ', '', 'LUPIN', '停靠'] })).toEqual(['Lupin', '卡片', '停靠'])
  })
  it('normalizeKeywords / parseKeywordText：多种分隔符、去重、限制数量', () => {
    expect(parseKeywordText('卡片, 停靠、cards；\n  卡片')).toEqual(['卡片', '停靠', 'cards'])
    expect(normalizeKeywords(Array.from({ length: 30 }, (_, i) => `k${i}`))).toHaveLength(20)
  })
})

describe('textHasTerm', () => {
  it('ASCII 词：大小写不敏感，按词边界', () => {
    expect(textHasTerm('请看看 LUPIN 的问题', 'lupin')).toBe(true)
    expect(textHasTerm('lupin,先这样', 'lupin')).toBe(true)
    expect(textHasTerm('lupines are flowers', 'lupin')).toBe(false)
    expect(textHasTerm('mylupin', 'lupin')).toBe(false)
    expect(textHasTerm('elm-query 的卡片', 'elm-query')).toBe(true)
  })
  it('含中文的词：按子串匹配', () => {
    expect(textHasTerm('把卡片停靠改一下', '卡片')).toBe(true)
    expect(textHasTerm('卡片', '停靠')).toBe(false)
  })
  it('正则特殊字符按字面匹配；空词不命中', () => {
    expect(textHasTerm('c++ 项目', 'c++')).toBe(true)
    expect(textHasTerm('abc', '')).toBe(false)
    expect(textHasTerm('a.b', 'a.b')).toBe(true)
    expect(textHasTerm('axb', 'a.b')).toBe(false)
  })
})

describe('findCrossProject', () => {
  it('命中其他项目、没命中当前项目：返回该项目与命中词', () => {
    expect(findCrossProject('lupin 的卡片停靠……', flagship, [lupin])).toEqual({ slug: 'lupin', name: 'Lupin', term: 'Lupin' })
    expect(findCrossProject('卡片停靠有问题', flagship, [lupin])?.term).toBe('卡片')
  })
  it('没命中任何其他项目：不拦截', () => {
    expect(findCrossProject('把 TK-1 提为 P0', flagship, [lupin])).toBeUndefined()
  })
  it('两个项目都命中：不拦截', () => {
    expect(findCrossProject('flagship 和 lupin 的接口对一下', flagship, [lupin])).toBeUndefined()
  })
  it('命中当前项目的关键词也算命中当前项目', () => {
    const cur = proj('flagship', 'Flagship', ['终端'])
    expect(findCrossProject('lupin 的终端', cur, [lupin])).toBeUndefined()
  })
  it('多个其他项目：取第一个命中的；列表里的当前项目被忽略', () => {
    const elm = proj('elm', 'ELM')
    expect(findCrossProject('elm 和 lupin', flagship, [flagship, lupin, elm])?.slug).toBe('lupin')
  })
})
