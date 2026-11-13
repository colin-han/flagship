import { describe, expect, it } from 'vitest'
import { IDLE, phaseAfterInstall, updateBannerText } from '../../src/renderer/updateLogic'

describe('updateBannerText', () => {
  it('显示分支与新提交数', () => {
    expect(updateBannerText({ behind: 3, branch: 'develop' })).toBe('develop 有 3 个新提交，可安装新版本')
  })
})

describe('phaseAfterInstall', () => {
  it('取消回到 idle，不做任何事', () => {
    expect(phaseAfterInstall({ status: 'cancelled' })).toBe(IDLE)
  })

  it('成功提示重启，失败带上日志路径', () => {
    expect(phaseAfterInstall({ status: 'done', logFile: '/l/a.log' })).toEqual({ kind: 'done', logFile: '/l/a.log' })
    expect(phaseAfterInstall({ status: 'failed', error: 'x', logFile: '/l/a.log' })).toEqual({ kind: 'failed', error: 'x', logFile: '/l/a.log' })
    expect(phaseAfterInstall({ status: 'failed', error: 'x' })).toEqual({ kind: 'failed', error: 'x', logFile: undefined })
  })
})
