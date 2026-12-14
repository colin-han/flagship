import { describe, expect, it } from 'vitest'
import { GLOSSARY, glossaryEntries, glossaryHint, TASK_FLOW } from '@shared/glossary'

/** docs/requirements/onboarding.md §4 概念清单里的 17 个概念，术语表必须全部覆盖。 */
const ONBOARDING_CONCEPTS = ['项目', '主工作分支', '主入口', 'architect', 'worker', 'INFRA', '讨论', '任务', '阶段', '待合并', '待发布', '挂起', '已暂停', 'Monitor', 'Scheduler', '运行模式', '休眠', '配置确认', '跨项目']

describe('glossary 术语表', () => {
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
