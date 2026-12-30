import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IntegrationDirInfo } from '../../src/shared/integrationDir'
import { INTEGRATION_DIR_TTL_MS, fileRootOf, integrationDirOf, integrationDirSupported, loadIntegrationDir, resetIntegrationDirCache } from '../../src/renderer/integrationDir'

/** 界面侧的主工作目录缓存（本机看板 TK-47）：路径只认主进程给的，不自己拼。 */

interface FlagshipApi {
  integrationDirInfo?: () => Promise<IntegrationDirInfo>
}

const install = (api: FlagshipApi): (() => void) => {
  vi.stubGlobal('window', { flagship: api })
  return () => vi.unstubAllGlobals()
}

beforeEach(() => {
  resetIntegrationDirCache()
  vi.stubGlobal('window', { flagship: {} })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const info = (slug: string, over: Partial<IntegrationDirInfo> = {}): IntegrationDirInfo => ({ slug, dir: `/wt/${slug}/integration`, branch: 'feature/x', exists: true, repoPath: `/repos/${slug}`, ...over })

describe('主工作目录信息（界面侧缓存）', () => {
  it('主进程没有这个接口（旧接口 / 测试的假环境）：文件根目录退回仓库目录', async () => {
    expect(integrationDirSupported()).toBe(false)
    expect(await loadIntegrationDir('demo')).toBeUndefined()
    expect(fileRootOf('demo', '/repos/demo')).toBe('/repos/demo')
  })

  it('路径只认主进程解析的主工作目录：取到之前是 undefined，取到之后是它（不是仓库目录）', async () => {
    const uninstall = install({ integrationDirInfo: async () => info('demo') })
    expect(fileRootOf('demo', '/repos/demo')).toBeUndefined()
    expect(await loadIntegrationDir('demo')).toEqual(info('demo'))
    expect(integrationDirOf('demo')).toEqual(info('demo'))
    expect(fileRootOf('demo', '/repos/demo')).toBe('/wt/demo/integration')
    uninstall()
  })

  it('缓存 30 秒；过期后重新问主进程（主工作目录换了位置就跟过去）；force 立即重问', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    let dir = '/wt/integration'
    const api = vi.fn(async () => info('demo', { dir }))
    install({ integrationDirInfo: api })
    await loadIntegrationDir('demo')
    vi.setSystemTime(INTEGRATION_DIR_TTL_MS - 1)
    expect((await loadIntegrationDir('demo'))?.dir).toBe('/wt/integration')
    expect(api).toHaveBeenCalledTimes(1)
    dir = '/wt/integration-moved'
    expect((await loadIntegrationDir('demo', { force: true }))?.dir).toBe('/wt/integration-moved')
    expect(api).toHaveBeenCalledTimes(2)
    vi.setSystemTime(INTEGRATION_DIR_TTL_MS * 3)
    expect((await loadIntegrationDir('demo'))?.dir).toBe('/wt/integration-moved')
    expect(api).toHaveBeenCalledTimes(3)
  })

  it('主进程回答的不是要的项目（切项目的瞬间）、或接口失败：不缓存，返回 undefined', async () => {
    install({ integrationDirInfo: async () => info('other') })
    expect(await loadIntegrationDir('demo')).toBeUndefined()
    expect(integrationDirOf('demo')).toBeUndefined()
    install({ integrationDirInfo: async () => Promise.reject(new Error('没有打开项目')) })
    expect(await loadIntegrationDir('demo')).toBeUndefined()
    expect(integrationDirOf('demo')).toBeUndefined()
    expect(fileRootOf('demo', '/repos/demo')).toBeUndefined()
  })

  it('主工作目录尚未创建：信息里 exists = false，目录是它应该在的位置', async () => {
    install({ integrationDirInfo: async () => info('demo', { dir: '/wt/demo/integration', exists: false }) })
    expect(await loadIntegrationDir('demo')).toMatchObject({ dir: '/wt/demo/integration', exists: false })
  })

  it('同时多次请求同一项目只问主进程一次', async () => {
    const api = vi.fn(async () => info('demo'))
    install({ integrationDirInfo: api })
    expect(await Promise.all([loadIntegrationDir('demo'), loadIntegrationDir('demo'), loadIntegrationDir('demo')])).toEqual([info('demo'), info('demo'), info('demo')])
    expect(api).toHaveBeenCalledTimes(1)
  })
})
