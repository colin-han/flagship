import { describe, expect, it } from 'vitest'
import { DEFAULT_LEVEL, describeRelease, developSyncText, pushText, RELEASE_LEVELS } from '../../src/renderer/releaseLogic'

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

describe('developSyncText (TK-85)', () => {
  it('已同步 / 跳过 / 未同步（带原因）/ 没有结果', () => {
    expect(developSyncText({ status: 'synced' })).toBe('；develop 已同步到 main')
    expect(developSyncText({ status: 'skipped' })).toContain('已跳过')
    expect(developSyncText({ status: 'unsynced', reason: '主工作目录不干净' })).toBe('；⚠ develop 未同步：主工作目录不干净')
    expect(developSyncText(undefined)).toBe('')
    const info = describeRelease({ phase: 'done', version: '1.2.3', logFile: '/l', developSync: { status: 'unsynced', reason: 'x' } })
    expect(info?.text).toContain('已发布 v1.2.3')
    expect(info?.text).toContain('develop 未同步：x')
  })
})

describe('pushText (TK-86)', () => {
  it('已推送 / 跳过 / 失败（带原因）/ 没有结果；完成提示里拼接推送状态', () => {
    expect(pushText({ status: 'pushed' })).toBe('；main 与 tag 已推送到远端')
    expect(pushText({ status: 'skipped', reason: '已指定 --no-push' })).toBe('；未推送（已指定 --no-push）')
    expect(pushText({ status: 'skipped' })).toBe('；未推送')
    expect(pushText({ status: 'failed', reason: '远端被更新过' })).toBe('；⚠ 推送失败（本地发布已完成）：远端被更新过')
    expect(pushText(undefined)).toBe('')
    // TK-313：按远端分别显示
    expect(pushText({ status: 'pushed', remotes: [{ name: 'origin', status: 'pushed' }, { name: 'github', status: 'pushed' }] })).toBe('；main 与 tag 已推送到 origin、github')
    expect(
      pushText({ status: 'failed', reason: 'github：被拒', remotes: [{ name: 'github', status: 'failed' }, { name: 'origin', status: 'pushed' }] })
    ).toBe('；⚠ 推送失败（已推送到 origin；失败：github）：github：被拒')
    const info = describeRelease({ phase: 'done', version: '1.0.0', logFile: '/l', push: { status: 'failed', reason: 'x' } })
    expect(info?.text).toContain('已发布 v1.0.0')
    expect(info?.text).toContain('推送失败')
  })
})
