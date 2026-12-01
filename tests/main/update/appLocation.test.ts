import { describe, expect, it } from 'vitest'
import { bundleOf, describeLocation, inspectAppLocation, type InspectDeps } from '../../../src/main/update/appLocation'

const deps = (over: Partial<InspectDeps> & { present?: string[] } = {}): InspectDeps => ({
  installDirs: ['/Applications', '/Users/x/Applications'],
  exists: (p) => (over.present ?? []).includes(p),
  writable: over.writable ?? (() => true)
})

describe('bundleOf', () => {
  it('从可执行文件路径得到 .app 路径', () => {
    expect(bundleOf('/Applications/Flagship.app/Contents/MacOS/Flagship')).toBe('/Applications/Flagship.app')
  })
})

describe('inspectAppLocation', () => {
  it('未打包：非正式（dev），不提示', () => {
    const loc = inspectAppLocation({ packaged: false, bundlePath: '' }, deps())
    expect(loc).toMatchObject({ official: false, reason: 'dev' })
    expect(describeLocation(loc)).toBeUndefined()
  })

  it('/Applications 下可写：正式位置', () => {
    expect(inspectAppLocation({ packaged: true, bundlePath: '/Applications/Flagship.app' }, deps())).toEqual({
      bundlePath: '/Applications/Flagship.app',
      official: true
    })
  })

  it('worktree 的 dist/ 下：非正式，并找到已安装版本', () => {
    const loc = inspectAppLocation(
      { packaged: true, bundlePath: '/Users/x/projects/flagship-worktrees/worker-1/dist/mac-arm64/Flagship.app' },
      deps({ present: ['/Applications/Flagship.app'] })
    )
    expect(loc).toMatchObject({ official: false, reason: 'worktree', installedPath: '/Applications/Flagship.app' })
    expect(describeLocation(loc)).toContain('/Applications/Flagship.app')
  })

  it('新默认布局 ~/.flagship/worktrees/<slug>/dist/ 下同样视为非正式（TK-359）', () => {
    const loc = inspectAppLocation({ packaged: true, bundlePath: '/Users/x/.flagship/worktrees/flagship/dist/mac-arm64/Flagship.app' }, deps())
    expect(loc).toMatchObject({ official: false, reason: 'worktree' })
  })

  it('没有已安装版本时提示先安装', () => {
    const loc = inspectAppLocation({ packaged: true, bundlePath: '/Users/x/flagship-worktrees/w/dist/mac-arm64/Flagship.app' }, deps())
    expect(loc.installedPath).toBeUndefined()
    expect(describeLocation(loc)).toContain('install-local.sh')
  })

  it('位于任意 git 工作区内：非正式', () => {
    const loc = inspectAppLocation({ packaged: true, bundlePath: '/Users/x/code/proj/out/Flagship.app' }, deps({ present: ['/Users/x/code/proj/.git'] }))
    expect(loc).toMatchObject({ official: false, reason: 'repo' })
  })

  it('目录不可写：非正式', () => {
    const loc = inspectAppLocation({ packaged: true, bundlePath: '/Applications/Flagship.app' }, deps({ writable: () => false }))
    expect(loc).toMatchObject({ official: false, reason: 'unwritable' })
  })

  it('已安装版本不会是自己', () => {
    const loc = inspectAppLocation({ packaged: true, bundlePath: '/Users/x/Applications/Flagship.app' }, deps({ present: ['/Users/x/Applications/Flagship.app'] }))
    expect(loc.installedPath).toBeUndefined()
    expect(loc.official).toBe(true)
  })
})
