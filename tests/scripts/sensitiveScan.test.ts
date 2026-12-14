import { describe, expect, it } from 'vitest'
import { BODY_END, COMMIT_MARK, formatFindings, parsePatterns, scanDiff, scanLog } from '../../scripts/sensitive-scan-lib.mjs'

const pats = (text: string) => {
  const r = parsePatterns(text)
  expect(r.errors).toEqual([])
  return r.patterns
}

describe('parsePatterns', () => {
  it('忽略空行与注释；普通写法区分大小写，/源/标志 写法带标志', () => {
    const p = pats('# 注释\n\nacme-core\n/\\bAcme\\b/i\n')
    expect(p.map((x) => x.source)).toEqual(['acme-core', '/\\bAcme\\b/i'])
    expect(p[0].re.test('ACME-CORE')).toBe(false)
    expect(p[1].re.test('ACME 项目')).toBe(true)
    expect(p[1].re.test('acmeX')).toBe(false)
  })
  it('非法正则报出行号；g / y 标志被去掉（避免 lastIndex 状态导致漏判）', () => {
    const r = parsePatterns('ok\n(unclosed\n/x/gi')
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toContain('第 2 行')
    expect(r.patterns.map((x) => x.re.flags)).toEqual(['', 'i'])
  })
})

describe('scanDiff', () => {
  const diff = [
    'diff --git a/docs/a.md b/docs/a.md',
    '--- a/docs/a.md',
    '+++ b/docs/a.md',
    '@@ -3,0 +4,2 @@',
    '+第一行没问题',
    '+这里提到了 acme-core 项目',
    '@@ -10 +12 @@',
    '-旧的 acme-core 被删除不算',
    '+替换后的行',
    'diff --git a/x b/acme-core/notes.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/acme-core/notes.md',
    '@@ -0,0 +1 @@',
    '+正文'
  ].join('\n')

  it('只看新增行与新文件路径，行号按新文件计算；删除行不算', () => {
    const f = scanDiff(diff, pats('acme-core'))
    expect(f.map((x) => x.where)).toEqual(['docs/a.md:5', 'acme-core/notes.md（文件路径）'])
    expect(f[0].text).toBe('这里提到了 acme-core 项目')
  })
  it('改名的目标路径也检查；没有命中返回空', () => {
    expect(scanDiff('rename from a.md\nrename to acme-core.md\n', pats('acme-core'))[0].where).toBe('acme-core.md（文件路径）')
    expect(scanDiff(diff, pats('nothing-here'))).toEqual([])
  })
  it('一行命中多条只报一次；超长行截断', () => {
    const long = `+${'x'.repeat(300)} acme-core ACME`
    const f = scanDiff(`+++ b/f.txt\n@@ -0,0 +1 @@\n${long}`, pats('acme-core\n/acme/i'))
    expect(f).toHaveLength(1)
    expect(f[0].text.length).toBeLessThanOrEqual(160)
  })
})

describe('scanLog', () => {
  const commit = (sha: string, msg: string, diffBody: string) => `${COMMIT_MARK}${sha}\n${msg}\n${BODY_END}\n${diffBody}`
  it('提交信息与各提交的新增内容都检查，并标出提交', () => {
    const log =
      commit('a'.repeat(40), 'feat: 支持 acme-core 的导入\n\n正文', '') +
      commit('b'.repeat(40), 'docs: 无关', '+++ b/r.md\n@@ -0,0 +1 @@\n+参考 acme-core\n')
    const f = scanLog(log, pats('acme-core'))
    expect(f.map((x) => [x.commit, x.where])).toEqual([
      ['aaaaaaa', '提交信息'],
      ['bbbbbbb', 'r.md:1']
    ])
    expect(formatFindings(f)).toContain('bbbbbbb r.md:1  命中 acme-core')
  })
  it('空输出与干净提交返回空', () => {
    expect(scanLog('', pats('acme-core'))).toEqual([])
    expect(scanLog(commit('c'.repeat(40), 'chore: x', '+++ b/a\n@@ -0,0 +1 @@\n+ok\n'), pats('acme-core'))).toEqual([])
  })
})
