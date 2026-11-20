import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { devDockIconPath } from '../src/main/appIcon'

const root = join(__dirname, '..')

describe('应用图标资源', () => {
  it('icon.icns 是合法的 icns 文件（魔数 icns，长度字段与文件大小一致）', () => {
    const buf = readFileSync(join(root, 'resources', 'icon.icns'))
    expect(buf.subarray(0, 4).toString('ascii')).toBe('icns')
    expect(buf.readUInt32BE(4)).toBe(buf.length)
    expect(buf.length).toBeGreaterThan(50_000) // 含 16~1024 的多个尺寸
  })

  it('icon.png 是 512×512 的 PNG', () => {
    const buf = readFileSync(join(root, 'resources', 'icon.png'))
    expect(buf.subarray(1, 4).toString('ascii')).toBe('PNG')
    expect([buf.readUInt32BE(16), buf.readUInt32BE(20)]).toEqual([512, 512])
  })

  it('SVG 源文件：1024 画布、圆角方形底板、强调色旗，且没有文字', () => {
    for (const f of ['flagship.svg', 'flagship-b.svg']) {
      const svg = readFileSync(join(root, 'resources', 'icon', f), 'utf8')
      expect(svg).toContain('viewBox="0 0 1024 1024"')
      expect(svg).toContain('width="824" height="824" rx="185"')
      expect(svg).toMatch(/#(E4572E|FF6B4A)/) // 珊瑚红强调色旗：flagship.svg 用 #FF6B4A（D-42），flagship-b.svg 用 #E4572E
      expect(svg).not.toMatch(/<text[\s>]/)
    }
  })

  it('electron-builder 配置了 mac.icon', () => {
    expect(readFileSync(join(root, 'electron-builder.yml'), 'utf8')).toMatch(/^\s+icon: resources\/icon\.icns$/m)
  })
})

describe('devDockIconPath', () => {
  const base = { appPath: '/app', exists: () => true }
  it('只在 macOS 的开发模式返回 png 路径', () => {
    expect(devDockIconPath({ ...base, isPackaged: false, platform: 'darwin' })).toBe('/app/resources/icon.png')
    expect(devDockIconPath({ ...base, isPackaged: true, platform: 'darwin' })).toBeUndefined()
    expect(devDockIconPath({ ...base, isPackaged: false, platform: 'linux' })).toBeUndefined()
  })

  it('图标文件不存在时不设置', () => {
    expect(devDockIconPath({ appPath: '/app', isPackaged: false, platform: 'darwin', exists: () => false })).toBeUndefined()
  })
})
