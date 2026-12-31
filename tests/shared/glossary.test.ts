import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GLOSSARY, glossaryEntries, glossaryHint, TASK_FLOW, type GlossaryKey } from '@shared/glossary'

/** docs/requirements/onboarding.md §4 概念清单里的概念，术语表必须全部覆盖。 */
const ONBOARDING_CONCEPTS = ['项目', '主工作分支', '主入口', 'Architect', 'worker', 'INFRA', '话题', '任务', '阶段', '待合并', '待发布', '待派单', '等待中', 'Monitor', '计划任务', '运行模式', '休眠', '配置确认', '跨项目消息']

/** 术语表条目 → 名词表（docs/requirements/glossary.md）里的中文名。没列的是只给新人看的界面说法，名词表里没有。 */
const NAMED: Partial<Record<GlossaryKey, string>> = {
  mainBranch: '主工作分支',
  mainEntry: '主入口',
  architect: 'Architect',
  worker: 'worker',
  tier: '档位',
  discussion: '话题',
  task: '任务',
  level: '难度级别',
  priority: '优先级',
  phase: '阶段',
  monitor: 'Monitor',
  scheduler: '计划任务',
  runMode: '运行模式',
  dormant: '休眠',
  crossProject: '跨项目消息'
}

describe('glossary 术语表', () => {
  it('名称和名词表一致', () => {
    const doc = readFileSync(resolve(__dirname, '../../docs/requirements/glossary.md'), 'utf8')
    const names = new Set([...doc.matchAll(/^\| \*\*(.+?)\*\* \|/gm)].map((m) => m[1]))
    for (const [key, name] of Object.entries(NAMED)) {
      expect(names, `名词表里没有「${name}」`).toContain(name)
      expect(GLOSSARY[key as GlossaryKey].term.startsWith(name), `${key}: ${GLOSSARY[key as GlossaryKey].term}`).toBe(true)
    }
  })

  it('覆盖 onboarding §4 的全部概念', () => {
    const terms = glossaryEntries().map((e) => e.term)
    for (const c of ONBOARDING_CONCEPTS) expect(terms.some((t) => t.includes(c)), c).toBe(true)
  })

  it('每个条目都有名称与一句话解释', () => {
    for (const e of glossaryEntries()) {
      expect(e.term.length, e.key).toBeGreaterThan(0)
      expect(e.brief.length, e.key).toBeGreaterThan(0)
    }
  })

  it('同一仓库可建多个项目、主工作分支各用各的（D-94）', () => {
    expect(GLOSSARY.project.brief).toContain('同一仓库可以建多个项目')
    expect(GLOSSARY.mainBranch.brief).toContain('各用各的')
  })

  it('glossaryHint 是 名称：解释', () => {
    expect(glossaryHint('mainBranch')).toBe(`主工作分支：${GLOSSARY.mainBranch.brief}`)
  })

  it('任务状态流转图与界面主状态用词一致', () => {
    expect([...TASK_FLOW]).toEqual(['待派单', '执行中', '待合并', '待发布', '已完成'])
  })
})
