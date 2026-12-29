import { existsSync, globSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classify, PATH_TESTS, SCAN_GUARD_TESTS, SLOW_PROJECT } from '../../scripts/check-merge-lib.mjs'
import config from '../../vitest.config'

/** 合并检查的选择规则（TK-572）：按路径分类的部分；按导入关系判断的部分见 checkMerge.test.ts。 */
const ROOT = resolve(__dirname, '../..')

describe('classify', () => {
  it('取不到改动列表、没有改动：全跑', () => {
    expect(classify(undefined)).toEqual({ all: '取不到改动列表' })
    expect(classify([])).toEqual({ all: '没有发现改动' })
  })

  it.each(['package.json', 'packages/board-core/package.json', 'yarn.lock', '.yarnrc.yml', 'vitest.config.ts', 'tsconfig.node.json', 'tests/helpers/waitFor.ts', 'scripts/check-merge-lib.mjs'])('改了 %s：全跑，写明原因', (f) => {
    expect(classify(['docs/a.md', f, 'src/main/a.ts'])).toEqual({ all: `改了 ${f}` })
  })

  it('不认识的路径：全跑', () => {
    expect(classify(['src/main/a.ts', 'tools/new.py'])).toEqual({ all: '不能判断 tools/new.py 影响哪些测试' })
    expect(classify(['scripts/new-script.sh'])).toEqual({ all: '不能判断 scripts/new-script.sh 影响哪些测试' })
    expect(classify(['resources/bin/new'])).toEqual({ all: '不能判断 resources/bin/new 影响哪些测试' })
  })

  it('文档、端到端测试、演示：不需要耗时测试', () => {
    expect(classify(['docs/requirements/a.md', 'README.md', 'e2e/a.spec.ts', 'demo/src/a.tsx', '.githooks/pre-commit'])).toEqual({ graph: [], tests: [] })
  })

  it('脚本按对应表；源码、测试、提示词按导入关系', () => {
    expect(classify(['scripts/update-watchdog.sh', 'scripts/sensitive-scan-lib.mjs'])).toEqual({
      graph: [],
      tests: ['tests/scripts/updateWatchdog.test.ts', 'tests/scripts/sensitiveScanCli.test.ts', 'tests/main/update/releaseScript.test.ts']
    })
    const files = ['src/main/git/gitService.ts', 'tests/main/a.test.ts', 'packages/board-core/src/a.ts', 'resources/prompts/worker.md']
    expect(classify(files)).toEqual({ graph: files, tests: [] })
    expect(classify(['src/main/cli.ts'])).toEqual({ graph: ['src/main/cli.ts'], tests: ['tests/main/external/cli.test.ts'] })
  })
})

describe('对应表完整', () => {
  const projects = (config as { test: { projects: { test: { name: string; include: string[] } }[] } }).test.projects
  const slow = (projects.find((p) => p.test.name === SLOW_PROJECT)?.test.include ?? []).flatMap((p) => globSync(p, { cwd: ROOT }))

  it('scripts/ 与 resources/bin/ 的每个文件都登记了；登记的文件与测试都存在，且测试在耗时组里', () => {
    const files = globSync(['scripts/**', 'resources/bin/**'], { cwd: ROOT, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => join(d.parentPath, d.name).slice(ROOT.length + 1))
    const all = files.filter((f) => !('all' in classify([f])))
    expect(files.filter((f) => !all.includes(f) && !f.startsWith('scripts/check-merge'))).toEqual([])
    expect(Object.keys(PATH_TESTS).filter((f) => !existsSync(join(ROOT, f)))).toEqual([])
    expect(Object.values(PATH_TESTS).flat().filter((t) => !slow.includes(t))).toEqual([])
  })

  it('耗时测试里按路径提到的脚本，都对应到这个测试', () => {
    const missing: string[] = []
    expect(slow.length).toBeGreaterThan(30)
    for (const t of slow) {
      if (t === 'tests/scripts/checkMerge.test.ts') continue // 只把路径当作数据
      const text = readFileSync(join(ROOT, t), 'utf8')
      for (const [f] of text.matchAll(/(?:scripts|resources\/bin)\/[\w.-]*\w/g)) {
        if (!existsSync(join(ROOT, f))) continue
        if (!PATH_TESTS[f]?.includes(t)) missing.push(`${t} → ${f}`)
      }
    }
    expect([...new Set(missing)]).toEqual([])
  })
})

describe('读源码目录的守护测试登记（TK-615）', () => {
  const projects = (config as { test: { projects: { test: { name: string; include: string[]; exclude?: string[] } }[] } }).test.projects
  const unitProject = projects.find((p) => p.test.name === 'unit')?.test
  const excluded = new Set((unitProject?.exclude ?? []).flatMap((p) => globSync(p, { cwd: ROOT })))
  const unit = (unitProject?.include ?? []).flatMap((p) => globSync(p, { cwd: ROOT })).filter((f) => !excluded.has(f))

  // 同 probe：用例里出现读目录的调用，又引用了仓库里的源码 / 脚本 / 提示词目录名，并且相对于 __dirname、cwd 或 ROOT 取路径
  const scansRepoSource = (text: string) =>
    /\b(readdirSync|readdir|globSync|glob)\s*\(/.test(text) && /(['"`])(src|scripts|resources|packages|docs|tests)(\/|\1)/.test(text) && /__dirname|process\.cwd\(\)|\bROOT\b|import\.meta/.test(text)

  it('普通测试里读取仓库源码目录的文件都登记在 SCAN_GUARD_TESTS 里（--related 靠它总是运行）', () => {
    expect(unit.length).toBeGreaterThan(100) // 目录读错了时不要静默通过
    const found = unit.filter((f) => scansRepoSource(readFileSync(join(ROOT, f), 'utf8')))
    expect(found.filter((f) => !SCAN_GUARD_TESTS.includes(f))).toEqual([])
  })

  it('登记的守护测试都存在，且在普通测试组里', () => {
    expect(SCAN_GUARD_TESTS.filter((f) => !unit.includes(f))).toEqual([])
  })
})
