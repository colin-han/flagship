import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
const builderYml = readFileSync(join(root, 'electron-builder.yml'), 'utf8')

/**
 * 打包架构不写死：没有指定架构时 electron-builder 默认取运行构建的 Node 的 process.arch（即本机 CPU）。
 * 两处任一写死都会出问题：配置里写死 arm64 而命令行传 --x64 时两个架构都会打；
 * 命令行写死 --arm64 时 x64 机器还要额外下载 arm64 版 Electron（约 120MB），网络一卡整个打包就超时失败。
 */
describe('打包架构跟随本机 CPU', () => {
  it('dist / dist:release 不指定架构', () => {
    for (const name of ['dist', 'dist:release']) {
      expect(pkg.scripts[name]).not.toMatch(/--(arm64|x64|ia32|universal)(\s|$)/)
    }
  })

  it('electron-builder.yml 的 target 不写死 arch', () => {
    expect(builderYml).not.toMatch(/^\s+arch:\s/m)
  })
})
