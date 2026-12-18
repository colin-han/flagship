import { describe, expect, it } from 'vitest'
import { archiveButtonText, archivedRowMeta, archiveInfoText, archiveResultLines, branchText, groupWorktrees, progressText, restoreResultLines, shouldPopConfirm } from '../../src/renderer/archiveLogic'
import type { ArchiveWorktreeInfo } from '../../src/shared/projectArchive'

const wt = (over: Partial<ArchiveWorktreeInfo>): ArchiveWorktreeInfo => ({ role: 'w-1', session: 's-w-1', label: 'W-1', path: '/p', exists: true, dirtyFiles: 0, bytes: 1024, ...over })

describe('归档前沟通（§11）', () => {
  it('归档按钮：有进行中的请求时是「继续归档」', () => {
    expect(archiveButtonText(undefined)).toBe('归档')
    expect(archiveButtonText({ status: 'discussing' })).toBe('继续归档')
    expect(archiveButtonText({ status: 'confirming' })).toBe('继续归档')
  })

  it('确认框推送：overview=true 只由总览窗口弹，发给发起窗口的直接弹', () => {
    expect(shouldPopConfirm({ overview: true }, true)).toBe(true)
    expect(shouldPopConfirm({ overview: true }, false)).toBe(false)
    expect(shouldPopConfirm({}, false)).toBe(true)
    expect(shouldPopConfirm({}, true)).toBe(true)
  })

  it('归档结果带额外打包与清理项；恢复结果带放回情况（含没覆盖的文件数与失败项）', () => {
    const a = archiveResultLines({ slug: 'demo', archivePath: '/a.tar.gz', freedBytes: 2048, removed: [], failed: [], unstopped: [], extras: 2, cleaned: ['/repo/.cache'] })
    expect(a).toContain('按清单额外打包 2 项（恢复时放回原路径）')
    expect(a).toContain('已清理 1 项：/repo/.cache')
    const r = restoreResultLines({
      slug: 'demo',
      restoredArchivePath: '/a.restored.tar.gz',
      worktrees: [],
      extras: [
        { path: '/repo/logs', status: 'restored', skippedExisting: 2 },
        { path: '/repo/x', status: 'failed', reason: '没有权限' }
      ]
    })
    expect(r).toContain('额外打包的 1 项已放回原路径（2 个已存在的文件没有覆盖）')
    expect(r).toContain('没能放回 /repo/x：没有权限（内容仍在压缩包的 extra/ 下）')
  })
})

describe('archiveLogic（TK-372）', () => {
  it('worktree 分组：存在的有改动的排前面；不存在的单列', () => {
    const g = groupWorktrees([wt({ role: 'a', label: 'A' }), wt({ role: 'b', label: 'B', dirtyFiles: 3 }), wt({ role: 'c', label: 'C', exists: false })])
    expect(g.existing.map((w) => w.label)).toEqual(['B', 'A'])
    expect(g.dirty.map((w) => w.label)).toEqual(['B'])
    expect(g.missing.map((w) => w.label)).toEqual(['C'])
  })

  it('分支文案：分支名 / detached HEAD 带短提交号', () => {
    expect(branchText({ branch: 'task/TK-1' })).toBe('task/TK-1')
    expect(branchText({ head: 'abcdef1234567' })).toBe('detached HEAD abcdef1')
    expect(branchText({})).toBe('detached HEAD')
  })

  it('进度文案：阶段 + 当前项', () => {
    expect(progressText({ phase: 'packing' })).toBe('打包数据目录')
    expect(progressText({ phase: 'removing-worktrees', item: 'W-1' })).toBe('删除 worktree · W-1')
  })

  it('归档结果：释放空间、压缩包路径、失败项与未停止会话', () => {
    const lines = archiveResultLines({ slug: 'a', archivePath: '/x/a.tar.gz', freedBytes: 3 * 1024 ** 3, removed: ['/w1', '/w2'], failed: [{ path: '/w3', reason: '占用' }], unstopped: ['s1'] })
    expect(lines[0]).toBe('释放约 3.0 GB，删除 2 个 worktree')
    expect(lines).toContain('压缩包：/x/a.tar.gz')
    expect(lines.some((l) => l.includes('/w3') && l.includes('占用'))).toBe(true)
    expect(lines.some((l) => l.includes('s1'))).toBe(true)
  })

  it('恢复结果：跳过的 worktree 及原因、初始化失败、保留的压缩包', () => {
    const lines = restoreResultLines({
      slug: 'a',
      restoredArchivePath: '/x/a.restored.tar.gz',
      worktrees: [
        { label: 'W-1', path: '/w1', status: 'created' },
        { label: 'W-2', path: '/w2', status: 'reused', setupError: 'yarn 失败' },
        { label: 'W-3', path: '/w3', status: 'skipped', reason: '路径被占用' }
      ]
    })
    expect(lines[0]).toBe('重建 1 个 worktree，复用已存在的 1 个')
    expect(lines.some((l) => l.includes('跳过 W-3') && l.includes('路径被占用'))).toBe(true)
    expect(lines.some((l) => l.includes('yarn 失败'))).toBe(true)
    expect(lines[lines.length - 1]).toContain('/x/a.restored.tar.gz')
  })

  it('恢复并打开：已打开 / 打开失败的结果行（TK-523）', () => {
    const base = { slug: 'a', restoredArchivePath: '/x/a.restored.tar.gz', worktrees: [] }
    expect(restoreResultLines({ ...base, opened: true }).at(-1)).toBe('项目已打开，团队继续执行')
    expect(restoreResultLines({ ...base, opened: false, openError: '窗口已关闭' }).at(-1)).toContain('自动打开失败：窗口已关闭')
    expect(restoreResultLines(base).some((l) => l.includes('打开'))).toBe(false)
  })

  it('总览已归档行的说明：归档时间与压缩包大小，有什么显示什么（TK-523）', () => {
    expect(archivedRowMeta({})).toBe('')
    expect(archivedRowMeta({ archiveBytes: 2048 })).toBe('压缩包 2.0 KB')
    expect(archivedRowMeta({ archivedAt: '2026-12-01T10:00:00.000Z', archiveBytes: 5 * 1024 * 1024 })).toMatch(/^归档于 .+ · 压缩包 5\.0 MB$/)
    expect(archivedRowMeta({ archivedAt: 'bad' })).toBe('归档于 bad')
  })

  it('旧式归档恢复：只说明取消了标记', () => {
    expect(restoreResultLines({ slug: 'a', restoredArchivePath: '', worktrees: [] })[0]).toContain('旧式归档')
  })

  it('归档记录一行描述含释放空间', () => {
    expect(archiveInfoText({ archivedAt: '2026-12-01T10:00:00.000Z', freedBytes: 2048 })).toContain('释放约 2.0 KB')
  })
})
