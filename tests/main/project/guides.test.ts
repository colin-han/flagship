import { describe, expect, it } from 'vitest'
import { guideIndex, guideTopics, readGuide } from '../../../src/main/project/guides'

const sessionNames = { architect: 'demo-architect', 'worker-1': 'demo-worker-1' }
const vars = {
  slug: 'demo',
  sessionNames,
  mainBranch: 'develop',
  goal: '演示',
  modelProviders: { architect: 'claude-official', 'worker-1': 'claude-official' }
}

describe('guide topic（TK-429 / D-83 q2）', () => {
  it('列出全部 topic 与首行一句话说明（含示例 README）', () => {
    expect(guideTopics()).toContain('README')
    const index = guideIndex()
    expect(index).toContain('- README — topic 文件的写法：首行一句话说明')
  })

  it('读取 topic：按调用者角色替换占位符，不残留 {{', () => {
    const text = readGuide('README', 'architect', vars)
    expect(text).toContain('# guide topic 写法')
    expect(text).toContain('当前项目为 `develop`')
    expect(text).not.toContain('{{mainBranch}}')
    expect(readGuide('README', 'worker-1', vars)).toContain('develop')
  })

  it('topic 不存在：报错并列出可用 topic', () => {
    expect(() => readGuide('nope', 'architect', vars)).toThrow(/没有名为 nope 的 guide topic[\s\S]*- README — /)
  })
})
