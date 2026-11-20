import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveAppDataRoot, resolveAppPaths } from '../../src/main/paths'

describe('resolveAppDataRoot', () => {
  it('没有设置 FLAGSHIP_APP_DATA_DIR 时用系统 appData', () => {
    expect(resolveAppDataRoot({}, '/fallback')).toBe('/fallback')
    expect(resolveAppDataRoot({ FLAGSHIP_APP_DATA_DIR: undefined }, '/fallback')).toBe('/fallback')
  })

  it('FLAGSHIP_APP_DATA_DIR 非空时覆盖（端到端测试隔离数据目录）', () => {
    expect(resolveAppDataRoot({ FLAGSHIP_APP_DATA_DIR: '/tmp/e2e' }, '/fallback')).toBe('/tmp/e2e')
    expect(resolveAppDataRoot({ FLAGSHIP_APP_DATA_DIR: '  /tmp/e2e  ' }, '/fallback')).toBe('/tmp/e2e')
  })

  it('FLAGSHIP_APP_DATA_DIR 为空白时视为未设置', () => {
    expect(resolveAppDataRoot({ FLAGSHIP_APP_DATA_DIR: '' }, '/fallback')).toBe('/fallback')
    expect(resolveAppDataRoot({ FLAGSHIP_APP_DATA_DIR: '   ' }, '/fallback')).toBe('/fallback')
  })
})

describe('resolveAppPaths', () => {
  it('dev 环境使用 Flagship-dev、端口 47822 与 -dev- 会话名', () => {
    const p = resolveAppPaths({ appDataDir: '/data', isPackaged: false })
    expect(p.isDev).toBe(true)
    expect(p.dataDir).toBe(join('/data', 'Flagship-dev'))
    expect(p.mcpPort).toBe(47822)
    expect(p.sessionName('flagship', 'triage')).toBe('flagship-dev-triage')
    expect(p.projectDir('flagship')).toBe(join('/data', 'Flagship-dev', 'projects', 'flagship'))
  })

  it('prod 环境使用 Flagship、端口 47821', () => {
    const p = resolveAppPaths({ appDataDir: '/data', isPackaged: true })
    expect(p.isDev).toBe(false)
    expect(p.dataDir).toBe(join('/data', 'Flagship'))
    expect(p.mcpPort).toBe(47821)
    expect(p.sessionName('flagship', 'triage')).toBe('flagship-triage')
  })

  it('worktree 分支前缀与会话名前缀一致：dev 为 <slug>-dev，prod 为 <slug>', () => {
    expect(resolveAppPaths({ appDataDir: '/d', isPackaged: false }).worktreeBranch('flagship', 'architect')).toBe(
      'flagship-dev/architect'
    )
    expect(resolveAppPaths({ appDataDir: '/d', isPackaged: true }).worktreeBranch('flagship', 'architect')).toBe(
      'flagship/architect'
    )
  })

  it('settings.mcpPort 覆盖默认端口', () => {
    expect(resolveAppPaths({ appDataDir: '/d', isPackaged: true, settings: { mcpPort: 5000 } }).mcpPort).toBe(5000)
    expect(resolveAppPaths({ appDataDir: '/d', isPackaged: false, settings: { mcpPort: 5001 } }).mcpPort).toBe(5001)
  })
})
