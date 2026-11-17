import { describe, expect, it } from 'vitest'
import { modelView } from '../../src/renderer/modelView'

describe('modelView（TK-89）', () => {
  it('还没有真实模型：显示配置值并标注（配置），淡色', () => {
    const v = modelView({ model: 'opus' })
    expect(v).toMatchObject({ text: 'opus（配置）', fromConfig: true, mismatch: false })
  })

  it('transcript 里的真实模型优先；悬停含完整 id、配置值、来源与时间', () => {
    const v = modelView({ model: 'sonnet', actualModel: 'claude-sonnet-5-5', actualModelAt: '2026-11-16T10:00:00Z' })
    expect(v).toMatchObject({ text: 'Sonnet 5.5', fromConfig: false, mismatch: false })
    expect(v.title).toContain('真实模型：claude-sonnet-5-5')
    expect(v.title).toContain('配置值：sonnet')
    expect(v.title).toContain('transcript')
  })

  it('transcript 暂无数据时用 session_hello 上报的模型', () => {
    const v = modelView({ model: 'opus', reportedModel: 'claude-opus-5-5' })
    expect(v.text).toBe('Opus 5.5')
    expect(v.title).toContain('session_hello')
  })

  it('与配置不符：mismatch 为 true，悬停说明原因', () => {
    const v = modelView({ model: 'opus', actualModel: 'claude-haiku-5-5' })
    expect(v.mismatch).toBe(true)
    expect(v.title).toContain('实际模型与配置不一致，可能是环境变量覆盖或 profile 错误')
    expect(modelView({ model: 'opus', actualModel: 'glm-5.3' }).mismatch).toBe(true)
  })
})
