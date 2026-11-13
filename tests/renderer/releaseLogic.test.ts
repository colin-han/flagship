import { describe, expect, it } from 'vitest'
import { DEFAULT_LEVEL, describeRelease, RELEASE_LEVELS } from '../../src/renderer/releaseLogic'

describe('describeRelease', () => {
  it('idle 不显示；默认级别 patch', () => {
    expect(describeRelease({ phase: 'idle' })).toBeNull()
    expect(DEFAULT_LEVEL).toBe('patch')
    expect(RELEASE_LEVELS).toEqual(['patch', 'minor', 'major'])
  })

  it('available：提示提交数，可查看 / 发布并选版本级别', () => {
    expect(describeRelease({ phase: 'available', ahead: 5, branch: 'develop', releaseBranch: 'main' })).toEqual({
      tone: 'info',
      text: 'develop 比 main 多 5 个提交，可发布',
      actions: ['view', 'release'],
      levelPicker: true
    })
  })

  it('releasing / done / failed', () => {
    expect(describeRelease({ phase: 'releasing', level: 'minor', logFile: '/l/r.log' })).toMatchObject({ actions: [], logFile: '/l/r.log', levelPicker: false })
    expect(describeRelease({ phase: 'done', version: '0.2.0', logFile: '/l' })).toMatchObject({ text: '已发布 v0.2.0，app 将自动更新', actions: ['dismiss'] })
    expect(describeRelease({ phase: 'failed', error: '检查失败', logFile: '/l' })).toMatchObject({
      tone: 'error',
      text: '发布失败（发布分支未改动）：检查失败',
      actions: ['retry', 'dismiss']
    })
  })
})
